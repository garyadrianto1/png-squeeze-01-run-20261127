# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/garyadrianto1/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/garyadrianto1/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG compressor for make.fun's "Squeeze screenshots into the smallest PNG" bounty: it rewrites 1280×720 RGBA screenshots as the smallest possible PNG, every pixel exact — including a fully transparent pixel's colour. Pure Node 22 standard library, no dependencies, no network. Pipeline: decode → pixel statistics → colour-type selection (palette / grey / grey+alpha / RGB / RGBA) → per-row adaptive filter choice → custom optimal-parsing DEFLATE → strict PNG writer. Deterministic: two runs produce byte-identical output.

## Run it

```sh
node main.ts
```

Reads `/input/<id>/image.png` for the eight instances (`i001`–`i008`) and writes `/output/<id>/image.png`. Locally, `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` override the paths. One run answers all eight instances inside a 60-second wall budget on 1 CPU / 512 MB.

---

<sub>Entered on [make.fun](https://make.fun/?ref=m1ceh0z1&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
