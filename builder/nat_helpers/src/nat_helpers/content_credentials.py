"""Embed C2PA Content Credentials in final model outputs before publication.

Only an explicit allowlist of public metadata enters the manifest. Request
prompts, account identifiers, input images, and ImageContext never enter it.
Signing uses a locally generated development certificate chain and private key.
"""

from __future__ import annotations

import base64
import io
import logging
import os
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

logger = logging.getLogger(__name__)

DEFAULT_CREATOR_NAME = "Icarus"
_SOURCE_TYPE = "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"
_MODEL_NAME = "Daedalus-Create"
_ALGORITHMS = {"es256", "es384", "es512", "ps256", "ps384", "ps512"}


class ContentCredentialsError(RuntimeError):
    """Safe to expose to the caller; never contains signing material."""


@dataclass(frozen=True)
class SigningConfig:
    mode: str
    certificate: str = ""
    private_key: str = ""
    algorithm: str = "es256"
    creator: str = DEFAULT_CREATOR_NAME

    @classmethod
    def from_env(cls) -> SigningConfig:
        mode = os.getenv("C2PA_SIGNING_MODE", "off").strip().lower()
        if mode == "off":
            return cls(mode=mode)
        if mode != "local":
            raise ContentCredentialsError("Invalid C2PA_SIGNING_MODE configuration.")
        config = cls(
            mode=mode,
            certificate=os.getenv("C2PA_CERTIFICATE_FILE", "").strip(),
            private_key=os.getenv("C2PA_PRIVATE_KEY_FILE", "").strip(),
            algorithm=os.getenv("C2PA_SIGNING_ALGORITHM", "es256").strip().lower(),
            creator=os.getenv("C2PA_CREATOR_NAME", DEFAULT_CREATOR_NAME).strip(),
        )
        if config.algorithm not in _ALGORITHMS or not config.creator:
            raise ContentCredentialsError("Invalid C2PA signing algorithm or creator.")
        required = [config.certificate, config.private_key]
        if not all(path and Path(path).is_file() for path in required):
            raise ContentCredentialsError("C2PA signing credential files are missing.")
        return config


def check_signing_configuration() -> None:
    """Reject missing configuration before paying for an image request."""
    SigningConfig.from_env()


@contextmanager
def _signer(config: SigningConfig):
    import c2pa

    with c2pa.Signer.from_info(
        c2pa.C2paSignerInfo(
            alg=getattr(c2pa.C2paSigningAlg, config.algorithm.upper()),
            sign_cert=Path(config.certificate).read_bytes(),
            private_key=Path(config.private_key).read_bytes(),
            ta_url=None,
        )
    ) as signer:
        yield signer


def _manifest(config: SigningConfig, *, is_publication: bool) -> dict:
    action = {
        "action": "c2pa.opened" if is_publication else "c2pa.created",
        "digitalSourceType": _SOURCE_TYPE,
        "softwareAgent": {"name": _MODEL_NAME},
    }
    if is_publication:
        action["parameters"] = {"ingredientIds": ["daedalus-create-output"]}
    return {
        "claim_generator_info": [{"name": "Daedalus Agent"}],
        "title": "AI-generated image" if is_publication else f"{_MODEL_NAME} output",
        "assertions": [
            {
                "label": "cawg.metadata",
                "data": {
                    "@context": {
                        "dc": "http://purl.org/dc/elements/1.1/",
                        "Iptc4xmpExt": "http://iptc.org/std/Iptc4xmpExt/2008-02-29/",
                    },
                    "dc:creator": [config.creator],
                    "Iptc4xmpExt:DigitalSourceType": _SOURCE_TYPE,
                },
            },
            {
                "label": "c2pa.actions.v2",
                "data": {"actions": [action]},
            },
        ],
    }


def sign_final_image(b64_data: str, mime_type: str) -> str:
    """Return the signed original bytes as base64, or unchanged bytes when off.

    Run in a worker thread. Each operation owns its SDK context and signer;
    there are no global native settings or reusable single-use builders.
    Signing or validation failure never falls back to unsigned publication.
    """
    config = SigningConfig.from_env()
    if config.mode == "off":
        return b64_data
    try:
        import c2pa

        if mime_type not in {"image/png", "image/jpeg", "image/webp", "image/gif"}:
            raise ValueError("Unsupported final image format")
        source = base64.b64decode(b64_data, validate=True)
        settings = {
            "core": {
                "decode_identity_assertions": False,
                "allowed_network_hosts": [],
                "max_decompressed_manifest_size_in_mb": 64,
            },
            "builder": {"thumbnail": {"enabled": False}},
            "verify": {
                "remote_manifest_fetch": False,
                "ocsp_fetch": False,
                "verify_after_sign": True,
            },
        }
        with c2pa.Context.from_dict(settings) as context, _signer(config) as signer:
            # CREATE starts a fresh Daedalus history, omitting provider manifests.
            # Inspect derives "AI model used" from source credentials, so sign
            # the model output before attaching it to the publication claim.
            with c2pa.Builder(
                _manifest(config, is_publication=False), context=context
            ) as builder:
                builder.set_intent(
                    c2pa.C2paBuilderIntent.CREATE,
                    c2pa.C2paDigitalSourceType.TRAINED_ALGORITHMIC_MEDIA,
                )
                model_output = io.BytesIO()
                builder.sign(signer, mime_type, io.BytesIO(source), model_output)
            model_bytes = model_output.getvalue()
            with c2pa.Builder(
                _manifest(config, is_publication=True), context=context
            ) as builder:
                # A regular claim binds the final bytes itself. UPDATE inherits
                # the parent's binding, which breaks WebP with this SDK version.
                builder.set_intent(c2pa.C2paBuilderIntent.EDIT)
                builder.add_ingredient(
                    {
                        "label": "daedalus-create-output",
                        "title": f"{_MODEL_NAME} output",
                        "relationship": "parentOf",
                    },
                    mime_type,
                    io.BytesIO(model_bytes),
                )
                output = io.BytesIO()
                builder.sign(signer, mime_type, io.BytesIO(model_bytes), output)
            signed = output.getvalue()
            # Read the actual asset again to verify its content binding. Trust
            # is evaluated by external validators using their own trust lists;
            # a test certificate may be Valid without being Trusted.
            with c2pa.Reader(mime_type, io.BytesIO(signed), context=context) as reader:
                if reader.get_validation_state() not in {"Valid", "Trusted"}:
                    raise ValueError("Signed asset failed C2PA validation")
            return base64.b64encode(signed).decode("ascii")
    except Exception as exc:
        logger.error("Final image C2PA signing failed (%s)", type(exc).__name__)
        raise ContentCredentialsError(
            "Content Credentials signing failed; the final image was not published."
        ) from None
