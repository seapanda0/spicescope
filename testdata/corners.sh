#!/bin/sh
# regenerate corner_{tt,ss,ff}.raw (run inside a container with ngspice + sky130A, e.g. iic-osic-tools)
for c in tt ss ff; do sed "s/@CORNER@/$c/g" corner.spice.in > corner_$c.spice && ngspice -b corner_$c.spice >/dev/null && rm corner_$c.spice; done
