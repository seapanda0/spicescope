"""Server smoke test (stdlib only):  python3 -m unittest discover -s tests"""
import json
import socket
import sys
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
from spicescope import cli  # noqa: E402

DATA = ROOT / "testdata"


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cli.Handler.state = cli.State([str(DATA / "rc.raw")], str(DATA), ["v(out)"])
        cls.port = free_port()
        cls.srv = ThreadingHTTPServer(("127.0.0.1", cls.port), cli.Handler)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.url = f"http://127.0.0.1:{cls.port}"

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def get(self, path):
        with urllib.request.urlopen(self.url + path, timeout=5) as r:
            return r.read(), r.headers

    def post(self, path, body):
        req = urllib.request.Request(self.url + path, data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=5) as r:
            return json.load(r)

    def test_index_and_assets(self):
        body, h = self.get("/")
        self.assertIn(b"spicescope", body)
        for f in ("app.js", "graph.js", "raw.js", "expr.js", "fmt.js", "style.css", "icon.svg"):
            self.get("/" + f)

    def test_init_and_raw(self):
        init = json.loads(self.get("/api/init")[0])
        self.assertEqual(init["plot"], ["v(out)"])
        data, h = self.get("/api/raw?path=" + urllib.request.quote(init["opens"][0]))
        self.assertTrue(data.startswith(b"Title:"))
        self.assertEqual(int(h["X-Size"]), len(data))

    def test_ls_lists_raw_files(self):
        ls = json.loads(self.get("/api/ls?path=" + urllib.request.quote(str(DATA)))[0])
        names = {e["name"] for e in ls["entries"]}
        self.assertIn("nmos_idvd.raw", names)
        self.assertNotIn("nmos_idvd.spice", names)

    def test_poll_and_open(self):
        r = self.post("/api/open", {"paths": [str(DATA)], "plot": []})
        self.assertGreater(r["n"], 3)
        p = self.post("/api/poll", {"paths": [str(DATA / "rc.raw")], "since": 0, "client": "t"})
        self.assertIn("mtime", p["stats"][str(DATA / "rc.raw")])
        self.assertTrue(p["opens"])

    def test_no_path_escape_for_static(self):
        with self.assertRaises(urllib.error.HTTPError):
            self.get("/../cli.py")

    def test_plot_dash_args(self):
        self.assertEqual(cli.fix_dash_values(["a.raw", "--plot", "-i(vds)"]), ["a.raw", "--plot=-i(vds)"])

    def test_container_path_mapping(self):
        cli.PATH_MAPS.insert(0, ("/no/such/mount", str(DATA)))
        self.assertEqual(cli.resolve("/no/such/mount/rc.raw"), (DATA / "rc.raw").resolve())


if __name__ == "__main__":
    unittest.main()
