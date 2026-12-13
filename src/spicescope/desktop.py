"""Desktop integration (freedesktop: Linux menus and file managers), user-level only.

install():   menu entry, icon, and a MIME type for ngspice raw files so a double-click on a
             .raw file opens spicescope. The type is recognised by content ("Title:" at the start
             of the file), so camera RAW images that also end in .raw keep their own viewer.
uninstall(): removes exactly those files.
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

from . import __version__

DATA = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share"))
DESKTOP = DATA / "applications" / "spicescope.desktop"
ICON = DATA / "icons" / "hicolor" / "scalable" / "apps" / "spicescope.svg"
MIMEXML = DATA / "mime" / "packages" / "spicescope.xml"
MIMETYPE = "application/x-spice-raw"

MIME_XML = f"""<?xml version="1.0" encoding="UTF-8"?>
<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">
  <mime-type type="{MIMETYPE}">
    <comment>SPICE raw waveform file</comment>
    <magic priority="80"><match type="string" value="Title:" offset="0"/></magic>
    <glob pattern="*.raw"/>
  </mime-type>
</mime-info>
"""


def _exe():
    exe = shutil.which("spicescope")
    if exe:
        return exe
    launcher = Path(__file__).resolve().parents[2] / "spicescope"   # source checkout
    if launcher.is_file():
        return str(launcher)
    return f"{sys.executable} -m spicescope"


def _run(*cmd):
    if shutil.which(cmd[0]):
        subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def install():
    exe = _exe()
    for p in (DESKTOP, ICON, MIMEXML):
        p.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(Path(__file__).parent / "web" / "icon.svg", ICON)
    MIMEXML.write_text(MIME_XML)
    DESKTOP.write_text(f"""[Desktop Entry]
Type=Application
Name=spicescope
GenericName=Waveform viewer
Comment=View ngspice raw files: sweep families, markers, calculator
Exec={exe} %F
Icon=spicescope
Terminal=false
Categories=Science;Electronics;Engineering;
MimeType={MIMETYPE};
Keywords=spice;ngspice;waveform;raw;simulation;
X-spicescope-version={__version__}
""")
    _run("update-mime-database", str(DATA / "mime"))
    _run("update-desktop-database", str(DATA / "applications"))
    _run("gtk-update-icon-cache", "-q", "-t", str(DATA / "icons" / "hicolor"))
    _run("xdg-mime", "default", DESKTOP.name, MIMETYPE)
    print(f"spicescope: added menu entry and .raw file association\n  {DESKTOP}\n  {MIMEXML}\n  {ICON}\n"
          f"  runs: {exe}\nUndo with: spicescope --uninstall-desktop")


def uninstall():
    for p in (DESKTOP, ICON, MIMEXML):
        if p.exists():
            p.unlink()
            print(f"removed {p}")
    _run("update-mime-database", str(DATA / "mime"))
    _run("update-desktop-database", str(DATA / "applications"))
