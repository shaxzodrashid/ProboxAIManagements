"""Run in a disposable networkless worker with /workspace on tmpfs."""

import asyncio
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from PIL import Image


async def smoke() -> None:
    params = StdioServerParameters(
        command=sys.executable,
        args=[
            "-I",
            "-m",
            "image_editor_plugin.server",
            "--managed-workspace",
            "/workspace",
        ],
    )
    async with stdio_client(params) as pipes, ClientSession(*pipes) as session:
        await session.initialize()

        async def call(name, /, **kwargs):
            response = await session.call_tool(name, kwargs)
            result = response.structuredContent
            if not result or not result["ok"]:
                raise RuntimeError(f"{name} failed: {result and result.get('error')}")
            return result

        status = (await call("system_preflight"))["outputs"]
        assert (
            status["workspace_mode"] == "managed" and status["google_fonts"] == "broker"
        )
        register = await call("workspace_register", root="/workspace")
        with TemporaryDirectory(dir="/workspace") as folder:
            project = {
                "workspace_id": register["outputs"]["workspace_id"],
                "project_path": Path(folder).name + "/test.image-work",
            }
            created = await call(
                "project_create", **project, name="Font test", width=900, height=140
            )
            fonts = []
            for source in ("all", "google"):
                result = await call(
                    "font_search", query="Geologica", options={"source": source}
                )
                fonts.append(
                    next(
                        f["font_id"]
                        for f in result["outputs"]["results"]
                        if f["family"] == "Geologica" and f["source"] == "google"
                    )
                )
            assert fonts[0] == fonts[1]
            phrase = "Cached sample" if "--offline" in sys.argv else "First sample"
            runs = [
                {
                    "text": phrase + " ",
                    "style": {"font_id": fonts[0], "bold": bold, "font_size": 38},
                }
                for bold in (False, True)
            ]
            result = await call(
                "text_layer_create",
                **project,
                name="Geologica",
                text={"runs": runs},
                x=16,
                y=16,
                expected_revision=created["revision"],
            )
            faces = result["outputs"]["asset"]["text_content"]["fonts"]
            assert all("Geologica" in face["family"] for face in faces)
            assert faces[0]["sha256"] != faces[1]["sha256"]
            await call("project_validate", **project)
            await call(
                "export_png",
                **project,
                expected_revision=result["revision"],
                output_path=Path(folder).name + "/test.png",
            )
            with Image.open(Path(folder) / "test.png") as image:
                assert image.size == (900, 140) and image.getbbox()
            print(
                "Google Fonts MCP passed",
                [(face["postscript_name"], face["sha256"]) for face in faces],
            )


asyncio.run(smoke())
