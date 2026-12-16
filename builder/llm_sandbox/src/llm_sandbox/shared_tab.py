"""Short-lived, owner-bound relay for one explicitly shared local tab."""

import asyncio
import json
import re
import secrets
import time
from typing import Literal
from urllib.parse import urlsplit

from nat_helpers.autonomous_llm import is_authenticated_autonomy_request
from nat_helpers.identity import trusted_request_header_from_context
from pydantic import BaseModel, ConfigDict, Field

from .llm_sandbox_function import _trusted_scope_from_context, _workspace_id_from_scope


class Control(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    ref: str = Field(pattern=r"^[a-f0-9]{8}-[0-9]{1,2}$")
    role: Literal["button", "link", "searchbox"]
    label: str = Field(max_length=100)


class Snapshot(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    text: str = Field(max_length=6000)
    controls: list[Control] = Field(max_length=40)


class Share:
    """The interactive Python tool process owns both ends. Nothing is queued on disk."""

    def __init__(self, origin: str, token: str):
        self.origin = origin
        self.token = token
        self.until = time.monotonic() + 900
        self.controls: dict[str, Control] = {}
        self.command: dict | None = None
        self.reply: asyncio.Future[str] | None = None
        self.ready = asyncio.Event()
        self.timer: asyncio.TimerHandle | None = None
        self.heartbeat = time.monotonic()

    def stop(self):
        if self.timer:
            self.timer.cancel()
        self.controls.clear()
        self.ready.set()
        if self.reply and not self.reply.done():
            self.reply.set_result("Error: tab sharing ended. Do not retry the action.")

    async def request(self, action) -> str:
        if self.reply:
            return "Error: another shared tab action is in progress."
        op = action.operation
        command = {"operation": op, "id": secrets.token_hex(16)}
        if op in ("click", "type"):
            control = self.controls.get(action.ref)
            if not control or (op == "type") != (control.role == "searchbox"):
                return "Error: observe the shared tab for a current control reference."
            command.update(control.model_dump())
            if op == "type":
                if not action.text or len(action.text) > 200:
                    return "Error: enter a short, non-sensitive search query."
                command["text"] = action.text
        elif op == "scroll" and action.delta and abs(action.delta) <= 4000:
            command["delta"] = action.delta
        elif op != "observe":
            return "Error: a local tab is shared. Use observe, scroll, click by ref or type a search by ref."
        self.controls = {}
        self.reply = asyncio.get_running_loop().create_future()
        self.deadline = time.monotonic() + 26
        self.command = command
        self.ready.set()
        try:
            return await asyncio.wait_for(self.reply, timeout=26)
        except TimeoutError:
            return "Error: shared tab timed out. Do not repeat the action. Ask the user to check the tab."
        finally:
            self.reply = None
            self.command = None
            self.ready.clear()


class SharedTabs:
    def __init__(self):
        self.tabs: dict[str, Share] = {}

    def drop(self, scope: str, tab: Share):
        if self.tabs.get(scope) is tab:
            del self.tabs[scope]
            tab.stop()

    def get(self, scope: str):
        tab = self.tabs.get(scope)
        now = time.monotonic()
        if tab and (now >= tab.until or now - tab.heartbeat > 40):
            self.drop(scope, tab)
            return None
        return tab

    async def route(self, scope: str, action) -> str | None:
        tab = self.get(scope)
        if not tab:
            return None
        if trusted_request_header_from_context(
            "x-daedalus-execution-scope"
        ).lower() not in ("", "chat"):
            return "Error: a shared tab requires interactive Chat."
        if action.operation == "close":
            self.drop(scope, tab)
            return '{"closed":true,"sharingEnded":true}'
        return await tab.request(action)

    async def exchange(self, builder, body: dict) -> dict:
        scope = _workspace_id_from_scope(_trusted_scope_from_context())
        if (
            not scope
            or is_authenticated_autonomy_request()
            or "browser_tool" not in builder.config["workflow"].get("tools", [])
            or trusted_request_header_from_context("x-daedalus-execution-scope").lower()
            not in ("", "chat")
        ):
            raise ValueError
        token = body["token"]
        if not isinstance(token, str) or not re.fullmatch("[a-f0-9]{64}", token):
            raise ValueError
        op = body["operation"]
        tab = self.get(scope)
        if op == "start":
            origin = body["origin"]
            if (
                not isinstance(origin, str)
                or not re.fullmatch(r"https://[a-z0-9.-]{1,253}(:[0-9]{1,5})?", origin)
                or not urlsplit(origin).hostname
            ):
                raise ValueError
            if tab:
                raise ValueError
            tab = self.tabs[scope] = Share(origin, token)
            tab.timer = asyncio.get_running_loop().call_later(
                900, self.drop, scope, tab
            )
            return {"active": True}
        # close can finish between a reply and the next poll.
        if not tab and op == "poll":
            return {"active": False}
        if not tab or not secrets.compare_digest(tab.token, token):
            raise ValueError
        if op == "stop":
            self.drop(scope, tab)
            return {"active": False}
        tab.heartbeat = time.monotonic()
        if op == "poll":
            try:
                await asyncio.wait_for(tab.ready.wait(), timeout=8)
            except TimeoutError:
                pass
            if self.get(scope) is not tab:
                return {"active": False}
            # Deliver once. A lost poll must never replay an action.
            command = tab.command
            if command and not command.get("sent"):
                tab.ready.clear()
                tab.command = {**command, "sent": True}
                remaining = min(tab.deadline, tab.until) - time.monotonic()
                return {
                    "active": True,
                    "command": {
                        **command,
                        "remainingMs": max(0, int(remaining * 1000)),
                    },
                }
            return {"active": True}
        if (
            op != "reply"
            or not tab.reply
            or tab.reply.done()
            or not tab.command
            or not tab.command.get("sent")
            or tab.command["id"] != body["id"]
        ):
            raise ValueError
        if body.get("denied") is True:
            result = "Error: shared tab action declined or unavailable. Do not retry."
        else:
            snapshot = Snapshot.model_validate(body["snapshot"])
            tab.controls = {c.ref: c for c in snapshot.controls}
            result = json.dumps(
                {"sharedTab": True, "origin": tab.origin, **snapshot.model_dump()},
                ensure_ascii=False,
            )
        tab.reply.set_result(result)
        return {"active": True}


shared_tabs = SharedTabs()
