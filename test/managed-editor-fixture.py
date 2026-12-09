"""Exercise the installed Image Editor's CPU-only project and PNG export code."""
import sys
from pathlib import Path
from PIL import Image
from image_editor_plugin.server import registry, projects
from image_editor_plugin.models import ImageFormat

work, source = Path(sys.argv[1]), Path(sys.argv[2])
wid, _ = registry.register(str(work))
with Image.open(source) as image:
    image.convert("RGBA").save(work / "source.png")
project = "exports.image-work"
if (work / project).exists():
    manifest = projects.inspect(wid, project)
else:
    projects.create(wid, project, "Pilot", 4, 4, "transparent")
    manifest, asset, *_ = projects.import_asset(wid, project, "source.png", 0)
    manifest, *_ = projects.add_layer(wid, project, asset.id, "Pinned artwork", 0, 0, 1.0, manifest.revision)
projects.export(wid, project, "poster.png", ImageFormat.PNG, manifest.revision, (work / "poster.png").exists())
