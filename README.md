# Canadian Cell Map

Interactive map of Canadian cellular towers built directly from ISED's monthly [Terrestrial Spectrum Licence Site Data Extract](https://ised-isde.canada.ca/site/spectrum-management-system/en/download-sms-data), with automated updates, directional sector visualization, terrain-aware signal estimation, and monthly deployment tracking.

## Features

- **Automated Monthly ISED ETL** (`etl/`): Checks ISED's `Site_Data_Extract_FX.zip` via HTTP `ETag`/`Last-Modified`, normalizes mixed power units (W vs. dBm), clusters colocated carriers within ~25 m, builds PMTiles vector tiles + 0.25° spatial detail shards, and generates a monthly deployment changelog.
- **Directionality & Downtilt Visualization**: Renders 3GPP-shaped radiation lobes from ISED's horizontal beamwidth, azimuth, frequency band, and EIRP, plus geometric vertical downtilt ground-strike bounds and a 360° sector compass rose.
- **Terrain-Aware Signal & Pin Testing**: Fetches public 30 m AWS Terrarium elevation tiles in a Web Worker to compute multi-knife-edge terrain diffraction, Fresnel zone clearance, estimated RSRP, and bandwidth/MIMO capacity scores for any tower or dropped pin in Canada.
- **Monthly Deployment Changelog**: Tracks newly added, 5G-upgraded, and removed sites across updates (and falls back to recent `date_last_changed` filings on initial bootstrap).

## Local Setup

```bash
# 1. Install frontend dependencies
pnpm install

# 2. Create Python ETL environment
uv venv .venv
uv pip install --python .venv/bin/python -e "etl[dev]"

# 3. Download ISED data and build tiles + shards
.venv/bin/python etl/build_data.py

# 4. Run dev server
pnpm dev
```

## License

MIT
