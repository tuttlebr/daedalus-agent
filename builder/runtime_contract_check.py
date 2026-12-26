#!/usr/bin/env python3
"""Build-time verification of the NAT-free tool service and installed clients."""

import asyncio
import importlib.util
import io
import wave
from importlib.metadata import distributions, version
from pathlib import Path
from types import SimpleNamespace

from packaging.version import Version

SECURITY_DEPENDENCY_RANGES = {
    "aiohttp": (Version("3.14.4"), Version("4")),
    "certifi": (Version("2026.10.19"), Version("2027")),
    "cryptography": (Version("50.0.0"), Version("51")),
    "fastfeedparser": (Version("0.5.10"), Version("0.6")),
    "langsmith": (Version("0.18.3"), Version("1")),
    "mcp": (Version("1.30.0"), Version("2")),
    "pillow": (Version("13.1.0.dev0"), Version("14")),
    "pyjwt": (Version("2.14"), Version("3")),
    "pymilvus": (Version("2.6.19"), Version("2.7")),
    "pyopenssl": (Version("26.4"), Version("27")),
    "starlette": (Version("1.3.1"), Version("2")),
    "transformers": (Version("5.25.0"), Version("6")),
    "urllib3": (Version("2.8"), Version("3")),
}


def main():
    if importlib.util.find_spec("orjson") is not None:
        raise RuntimeError("Unexpected orjson runtime dependency")
    if importlib.util.find_spec("nat") is not None:
        raise RuntimeError("NeMo Agent Toolkit must not be installed")
    if any(
        dist.metadata["Name"].lower().startswith("nvidia-nat")
        for dist in distributions()
    ):
        raise RuntimeError("Unexpected NVIDIA NAT dependency")
    for module in ("speech_recognition", "pydub"):
        if importlib.util.find_spec(module) is not None:
            raise RuntimeError(
                f"Unused transcription dependency is installed: {module}"
            )
    for name, (minimum, maximum) in SECURITY_DEPENDENCY_RANGES.items():
        installed = Version(version(name))
        if not minimum <= installed < maximum:
            raise RuntimeError(f"{name} is outside its security-tested range")
    import certifi
    from PIL import features

    for codec in ("jpg", "zlib", "webp"):
        if not features.check(codec):
            raise RuntimeError(f"Pillow was built without {codec} support")

    public_roots = Path(__file__).parent / "runtime-public-ca.pem"
    if public_roots.read_bytes() != Path(certifi.where()).read_bytes():
        raise RuntimeError("Rust public trust roots differ from installed certifi")
    from daedalus_runtime.service import create_app
    from daedalus_runtime.tools import load_tool_factories
    from tool_catalog_contract_check import check_catalog

    load_tool_factories()
    create_app()
    asyncio.run(check_catalog(skills_directory=Path("/skills")))
    # Removing speech dependencies must preserve local audio metadata conversion.
    # Exercise the installed converter, which handles missing transcription
    # dependencies itself, without contacting a speech service.
    from markitdown import StreamInfo
    from markitdown.converters import AudioConverter

    audio = io.BytesIO()
    with wave.open(audio, "wb") as wav:
        wav.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        wav.writeframes(b"\x00\x00" * 80)
    audio.seek(0)
    converted = AudioConverter().convert(audio, StreamInfo(extension=".wav"))
    if "Audio Transcript:" in converted.markdown:
        raise RuntimeError("Audio metadata conversion unexpectedly transcribed speech")
    # The client imports API schemas while constructing each extraction task,
    # but its wheel metadata doesn't declare the API package. Exercise the real
    # paired packages and every file-type path the application exposes. Stub
    # only the live Milvus dimension probe so this remains a build-time check.
    importlib.import_module("autonomous_agent.worker")

    import nat_nv_ingest.nat_nv_ingest as ingest_module
    from nat_nv_ingest.nat_nv_ingest import NvIngestFunctionConfig, _build_ingestor
    from nv_ingest_client.client import Ingestor

    original_dimension_check = ingest_module._validate_embedding_dimension
    ingest_module._validate_embedding_dimension = lambda *_args, **_kwargs: None
    try:
        for filename in (
            "contract.txt",
            "contract.pdf",
            "contract.docx",
            "contract.pptx",
        ):
            ingestor = _build_ingestor(
                nv_client=SimpleNamespace(),
                document_bytes=b"runtime contract",
                filename=filename,
                config=NvIngestFunctionConfig(enable_image_filter=False),
                collection_name="runtime_contract",
                chunk_size=256,
                chunk_overlap=32,
            )
            if not isinstance(ingestor, Ingestor):
                raise RuntimeError(
                    f"NV-Ingest didn't build a real chain for {filename}"
                )
    finally:
        ingest_module._validate_embedding_dimension = original_dimension_check

    print("Runtime contract passed: no NAT, typed tools, APIs, and NV-Ingest clients")


if __name__ == "__main__":
    main()
