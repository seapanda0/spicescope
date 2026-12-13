"""spicescope command line: local server + launcher.

The server binds to 127.0.0.1, serves the web UI from the package and the raw files' bytes, and
reports file modification times for reload. All parsing and drawing happens in the browser.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from . import __version__

WEB = Path(__file__).resolve().parent / "web"
DEFAULT_PORT = 8765
MIME = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml"}
LOG = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "spicescope" / "server.log"


def default_maps():
    """Path mappings tried when a path does not exist (simulator in a container, viewer on the host).

    iic-osic-tools mounts $DESIGNS (default ~/eda/designs) at /foss/designs. More mappings:
    SPICESCOPE_MAP="/container/a=/host/a,/container/b=/host/b" or --map.
    """
    maps = []
    for item in filter(None, os.environ.get("SPICESCOPE_MAP", "").split(",")):
        src, _, dst = item.partition("=")
        maps.append((src, os.path.expanduser(dst)))
    maps.append(("/foss/designs", os.environ.get("DESIGNS", str(Path.home() / "eda" / "designs"))))
    return maps


PATH_MAPS = default_maps()


def resolve(p: str) -> Path:
    p = os.path.expanduser(p)
    if not os.path.exists(p):
        for src, dst in PATH_MAPS:
            if p == src or p.startswith(src.rstrip("/") + "/"):
                q = dst + p[len(src):]
                if os.path.exists(q):
                    return Path(q).resolve()
    return Path(p).resolve()


def expand(paths):
    """Files stay files; folders expand to the .raw files inside (not recursive)."""
    out = []
    for p in paths:
        r = resolve(p)
        if r.is_dir():
            out += sorted(str(f) for f in r.iterdir() if f.suffix.lower() == ".raw" and f.is_file())
        elif r.is_file():
            out.append(str(r))
        else:
            print(f"spicescope: not found: {p}", file=sys.stderr)
    return out


class State:
    def __init__(self, initial, cwd, plot=None):
        self.lock = threading.Lock()
        self.seq = 0
        self.opens = []          # [(seq, [paths], [plot exprs])]
        self.initial = initial
        self.plot = plot or []
        self.cwd = cwd
        self.last_poll = 0.0
        self.last_bye = 0.0
        self.clients = {}        # browser window id -> last poll time
        self.started = time.time()


class Handler(BaseHTTPRequestHandler):
    server_version = "spicescope/" + __version__
    state: State = None

    def log_message(self, fmt, *args):  # quiet
        pass

    # --- helpers
    def _host_ok(self):
        host = (self.headers.get("Host") or "").split(":")[0]
        return host in ("127.0.0.1", "localhost", "[::1]", "")

    def _send(self, code, body, ctype="application/json", headers=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _err(self, code, text):
        self._send(code, text, "text/plain; charset=utf-8")

    def _json_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        data = self.rfile.read(n) or b"{}"
        return json.loads(data)

    # --- routes
    def do_GET(self):
        if not self._host_ok():
            return self._err(403, "bad host")
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        if u.path == "/api/init":
            st = self.state
            with st.lock:
                return self._send(200, {"cwd": st.cwd, "opens": st.initial, "plot": st.plot, "seq": st.seq,
                                        "poll_age": time.time() - st.last_poll})
        if u.path == "/api/ls":
            return self._ls(q.get("path", [""])[0], q.get("all", ["0"])[0] == "1")
        if u.path == "/api/raw":
            return self._raw(q.get("path", [""])[0])
        # static
        rel = "index.html" if u.path in ("/", "") else u.path.lstrip("/")
        f = (WEB / rel).resolve()
        if WEB not in f.parents or not f.is_file():
            return self._err(404, "not found")
        self._send(200, f.read_bytes(), MIME.get(f.suffix, "application/octet-stream"))

    def do_POST(self):
        if not self._host_ok():
            return self._err(403, "bad host")
        u = urllib.parse.urlparse(self.path)
        st = self.state
        try:
            body = self._json_body()
        except json.JSONDecodeError:
            return self._err(400, "bad json")
        if u.path == "/api/poll":
            stats = {}
            for p in body.get("paths", []):
                try:
                    s = os.stat(resolve(p))
                    stats[p] = {"mtime": s.st_mtime, "size": s.st_size}
                except OSError:
                    stats[p] = None
            since = int(body.get("since", 0))
            with st.lock:
                st.last_poll = time.time()
                if body.get("client"):
                    st.clients[body["client"]] = st.last_poll
                opens = [[s, ps, pl] for s, ps, pl in st.opens if s > since]
                seq = st.seq
            return self._send(200, {"stats": stats, "opens": opens, "seq": seq})
        if u.path == "/api/bye":
            with st.lock:
                st.clients.pop(body.get("client"), None)
                st.last_bye = time.time()
            return self._send(200, {"ok": True})
        if u.path == "/api/log":
            print("spicescope[browser]:", body.get("msg", ""), file=sys.stderr, flush=True)
            return self._send(200, {"ok": True})
        if u.path == "/api/open":
            paths = expand(body.get("paths", []))
            with st.lock:
                st.seq += 1
                st.opens.append((st.seq, paths, body.get("plot", [])))
                st.opens = st.opens[-50:]
            return self._send(200, {"ok": True, "n": len(paths)})
        self._err(404, "not found")

    def _ls(self, path, show_all):
        p = resolve(path or self.state.cwd)
        if p.is_file():
            p = p.parent
        if not p.is_dir():
            return self._err(404, f"no such folder: {path}")
        entries = []
        try:
            it = list(os.scandir(p))
        except PermissionError:
            return self._err(403, f"permission denied: {p}")
        for e in it:
            if e.name.startswith("."):
                continue
            try:
                isdir = e.is_dir()
                st = e.stat()
            except OSError:
                continue
            if not isdir and not show_all and not e.name.lower().endswith(".raw"):
                continue
            entries.append({"name": e.name, "dir": isdir, "size": st.st_size, "mtime": st.st_mtime})
        entries.sort(key=lambda e: (not e["dir"], e["name"].lower()))
        self._send(200, {"path": str(p), "parent": str(p.parent), "entries": entries})

    def _raw(self, path):
        p = resolve(path)
        if not p.is_file():
            return self._err(404, f"no such file: {path}")
        try:
            s1 = p.stat()
            data = p.read_bytes()
        except OSError as e:
            return self._err(500, str(e))
        self._send(200, data, "application/octet-stream", {
            "X-Mtime": repr(s1.st_mtime), "X-Size": str(len(data)), "X-Path": urllib.parse.quote(path)})


def open_window(url):
    """Prefer a Chromium-family browser in --app mode (own window, no tabs or URL bar)."""
    cmd = os.environ.get("SPICESCOPE_BROWSER")
    quiet = {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL, "start_new_session": True}
    if cmd:
        subprocess.Popen(cmd.split() + [url], **quiet)
        return
    for exe in ("chromium", "chromium-browser", "ungoogled-chromium", "google-chrome", "google-chrome-stable",
                "brave-browser", "microsoft-edge"):
        if shutil.which(exe):
            subprocess.Popen([exe, f"--app={url}"], **quiet)
            return
    if shutil.which("flatpak"):
        for app in ("io.github.ungoogled_software.ungoogled_chromium", "org.chromium.Chromium",
                    "com.google.Chrome", "com.brave.Browser"):
            if subprocess.run(["flatpak", "info", app], capture_output=True).returncode == 0:
                subprocess.Popen(["flatpak", "run", app, f"--app={url}"], **quiet)
                return
    webbrowser.open(url)


def running_instance(port):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/init", timeout=1.5) as r:
            if r.headers.get("Server", "").startswith("spicescope/"):
                return json.load(r)
    except (urllib.error.URLError, OSError, ValueError):
        pass
    return None


def idle_watch(srv, st, grace=20.0, no_client=120.0, stale=300.0):
    """Stop a background server once no browser window is left."""
    while True:
        time.sleep(5)
        now = time.time()
        with st.lock:
            for cid, t in list(st.clients.items()):
                if now - t > stale:        # hidden windows poll slowly; give them time
                    del st.clients[cid]
            ever = bool(st.last_poll)
            alone = not st.clients
            quiet_since = max(st.last_bye, st.started) if ever else st.started
        if alone and now - quiet_since > (grace if ever else no_client):
            srv.shutdown()
            return


def serve(a, files):
    Handler.state = st = State(files, os.getcwd(), a.plot)
    try:
        srv = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    except OSError as e:
        sys.exit(f"spicescope: cannot listen on port {a.port}: {e}")
    srv.daemon_threads = True
    url = f"http://127.0.0.1:{a.port}/"
    print(f"spicescope {__version__}: {url}" + ("" if a.background_child else "   (Ctrl+C to stop)"), flush=True)
    if a.background_child:
        threading.Thread(target=idle_watch, args=(srv, st), daemon=True).start()
    if not a.no_browser:
        threading.Timer(0.3, lambda: open_window(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print()


def start_background(argv, port):
    """Re-run ourselves as a detached server; return once it answers."""
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with open(LOG, "ab") as log:
        subprocess.Popen([sys.executable, "-m", "spicescope", "--background-child", *argv],
                         stdout=log, stderr=log, stdin=subprocess.DEVNULL, start_new_session=True,
                         env={**os.environ, "PYTHONPATH": str(WEB.parent.parent) + os.pathsep + os.environ.get("PYTHONPATH", "")})
    for _ in range(50):
        time.sleep(0.1)
        if running_instance(port):
            return True
    return False


def fix_dash_values(argv):
    """argparse can't take '--plot -i(vds)'; turn it into '--plot=-i(vds)'."""
    out, it = [], iter(argv)
    for x in it:
        if x == "--plot":
            nxt = next(it, None)
            out.append("--plot" if nxt is None else f"--plot={nxt}")
        else:
            out.append(x)
    return out


def main(argv=None):
    argv = fix_dash_values(list(sys.argv[1:] if argv is None else argv))
    ap = argparse.ArgumentParser(
        prog="spicescope",
        description="Waveform viewer for ngspice raw files. Opens files in the running viewer, "
                    "or starts it (in the background) and opens a window.",
        epilog="examples:\n"
               "  spicescope                          open the viewer, last session restored\n"
               "  spicescope tran.raw ac.raw          open files\n"
               "  spicescope sim/output_tran/         every .raw in a folder\n"
               "  spicescope idvd.raw --plot -i(vds) --plot 'deriv(-i(vds))'\n",
        formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("paths", nargs="*", help="raw files or folders to open")
    ap.add_argument("--plot", action="append", default=[], metavar="EXPR",
                    help="plot EXPR from the last file; repeat for more strips, ';' separates traces in one strip")
    ap.add_argument("-p", "--port", type=int, default=int(os.environ.get("SPICESCOPE_PORT", DEFAULT_PORT)))
    ap.add_argument("-f", "--foreground", action="store_true",
                    help="run the server in this terminal (Ctrl+C stops it) instead of in the background")
    ap.add_argument("--no-browser", action="store_true", help="don't open a window")
    ap.add_argument("--map", action="append", default=[], metavar="SRC=DST",
                    help="map a path prefix, e.g. a container mount: /foss/designs=~/eda/designs")
    ap.add_argument("--install-desktop", action="store_true",
                    help="add a desktop menu entry and open .raw files from the file manager with spicescope")
    ap.add_argument("--uninstall-desktop", action="store_true", help="remove what --install-desktop added")
    ap.add_argument("-V", "--version", action="version", version=f"spicescope {__version__}")
    ap.add_argument("--background-child", action="store_true", help=argparse.SUPPRESS)
    a = ap.parse_args(argv)

    if a.install_desktop or a.uninstall_desktop:
        from . import desktop
        return desktop.install() if a.install_desktop else desktop.uninstall()
    for m in a.map:
        src, _, dst = m.partition("=")
        PATH_MAPS.insert(0, (src, os.path.expanduser(dst)))
    files = expand(a.paths)
    if a.paths and not files:
        sys.exit(1)
    url = f"http://127.0.0.1:{a.port}/"

    if a.background_child:
        return serve(a, files)
    inst = running_instance(a.port)
    if inst is not None:
        if files:
            req = urllib.request.Request(url + "api/open", data=json.dumps({"paths": files, "plot": a.plot}).encode(),
                                         headers={"Content-Type": "application/json"})
            urllib.request.urlopen(req, timeout=3).read()
            print(f"spicescope: opened {len(files)} file(s) in the running viewer")
        if inst.get("poll_age", 99) > 3 and not a.no_browser:
            open_window(url)
        return
    if a.foreground:
        return serve(a, files)
    if not start_background([x for x in argv if x not in ("-f", "--foreground")], a.port):
        sys.exit(f"spicescope: the server did not start, see {LOG}")
    print(f"spicescope: viewer at {url}")


if __name__ == "__main__":
    main()
