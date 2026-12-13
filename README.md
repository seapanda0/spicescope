# spicescope

A waveform viewer for ngspice `.raw` files, made for analog design work: sweep families drawn as
families, cursors that give you numbers, and a reload button for the simulate → look → tweak loop.

![Id–Vds family of a sky130 nfet with two vertical markers and gds per curve](docs/idvd.png)

- **Sweep families.** A nested `dc Vds 0 1.8 0.01 Vgs 0.6 1.8 0.2` becomes one trace with one
  curve per Vgs step, labelled `g=1.2V`. spicescope finds the stepped value by itself. It merges
  `alter`/`foreach` loops that write `dc1 dc2 …` the same way, and overlays the same signal from
  several files, such as corners or Monte Carlo runs, labelled by the part of the file name that
  differs. The calculator works per curve, so `deriv(-i(vds))` gives gds for every Vgs.
- **Markers like Virtuoso's.** `V` vertical (every curve's value, Δx and 1/Δx between markers),
  `H` horizontal (every crossing, rising or falling), `M` point marker on a curve, `A`/`B` delta
  pair (Δx, Δy, slope; in dB/decade on log axes). Drag them, double-click one to type a position,
  and copy all values from the marker table.
- **Reload.** One button (`R`) re-reads the files and keeps traces, zoom and markers. The button
  turns amber when a file changed on disk. Tick **auto** to reload as soon as the simulator has
  finished writing.
- **AC.** Complex signals plot as dB20 on a log axis. One click gives a Bode plot, and the
  calculator has `bw`, `ugf`, `pm`, `gmargin` and `groupdelay`.
- Undo and redo for everything you do to a graph: traces, expressions, markers, zoom, axes and strips.
- Stacked strips with one y axis per unit, box and wheel zoom, tabs, a calculator with per-curve
  measurements (`cross`, `rise`, `value`, `ymax`, `avg`, `rms`, `freq`, …), PNG and CSV export,
  dark and light themes. The session is kept between runs.

| Bode plot with A/B delta markers | Three corners overlaid |
|---|---|
| ![Bode plot](docs/ac.png) | ![Corners](docs/corners.png) |

## Install

You need Python 3.10 or newer and a browser. There are no other dependencies.

```bash
pipx install git+https://github.com/seapanda0/spicescope      # or: uv tool install git+https://github.com/seapanda0/spicescope
```

Or run it from a clone without installing anything:

```bash
git clone https://github.com/seapanda0/spicescope && ln -s "$PWD/spicescope/spicescope" ~/.local/bin/spicescope
```

On Linux, add it to the application menu and make `.raw` files open with it from the file
manager:

```bash
spicescope --install-desktop        # undo: spicescope --uninstall-desktop
```

ngspice raw files are recognised by their content, so camera RAW photos keep opening in your
photo viewer.

## Use

```bash
spicescope                                  # open the viewer
spicescope tran.raw ac.raw                  # open files
spicescope sim/output_tran/                 # every .raw in a folder
spicescope idvd.raw --plot '-i(vds)' --plot 'deriv(-i(vds))'   # open with traces plotted, one strip each
```

The command returns at once. The first call starts a small server in the background and opens a
window. Later calls add their files to that window. The server stops by itself about 20 seconds
after you close the last window. Run with `-f` to keep it in the terminal instead.

In the window: pick a plot under **Results**, then double-click, press Enter on, or drag signals
onto the graph. Press `?` for all keys.

| Key | | Key | |
|---|---|---|---|
| `V` `H` `M` `A` `B` | markers at the mouse | `F` / `X` / `Y` | fit all / x / y |
| `Del` | delete marker or trace | `Ctrl+Z` / `Ctrl+Shift+Z` | undo / redo |
| `R` | reload files | `L` / `Shift+L` | log y / log x |
| `O` | open a file | `C` | calculator |

Drag a box to zoom (a flat box zooms x only). The wheel zooms x, Shift+wheel zooms y, and
middle-drag pans.

### Simulating in a container

If ngspice runs in a container such as
[iic-osic-tools](https://github.com/iic-jku/IIC-OSIC-TOOLS) and spicescope runs on the host,
paths printed inside the container work as they are. `/foss/designs/…` maps to `~/eda/designs/…`
(or `$DESIGNS`). Add more mappings with `--map /container/path=/host/path` or
`SPICESCOPE_MAP="/a=/b,/c=/d"`. Leave **auto** reload on, and the plots follow every simulation.

### xschem

If xschem runs on the same machine as spicescope, add a waveform viewer in *Simulation →
Configure simulators and tools*, or in `xschemrc`:

```tcl
set sim(spicewave,0,cmd) {spicescope "$n.raw"}
```

## Settings

| Environment variable | Default | |
|---|---|---|
| `SPICESCOPE_PORT` | `8765` | local port (`-p`) |
| `SPICESCOPE_BROWSER` | Chromium-family in `--app` mode, else the default browser | e.g. `firefox --new-window` |
| `SPICESCOPE_MAP` | `/foss/designs=$DESIGNS` | container → host path prefixes |

The server listens on 127.0.0.1 only and checks the Host header. It can read any file your user
can, so don't forward the port to other machines.

## Development

The code is plain ES modules and the Python standard library, with no build step.

```
src/spicescope/cli.py        server and launcher
src/spicescope/desktop.py    menu entry + MIME type
src/spicescope/web/raw.js    raw parser (binary/ASCII, real/complex), sweep segmentation, step detection
src/spicescope/web/expr.js   calculator
src/spicescope/web/graph.js  canvas strips, axes, markers
src/spicescope/web/app.js    UI, reload, session
testdata/                    small ngspice decks (sky130) and the raw files they produce
```

```bash
node tests/test_core.mjs                    # parser, families, calculator
python3 -m unittest discover -s tests       # server
./spicescope -f --no-browser --port 8799 &  # then headless screenshots of UI scenarios:
tests/shot.sh idvd /tmp/idvd.png 8799       # scenarios: idvd family alter ac corners interact family-light
```

## License

MIT
