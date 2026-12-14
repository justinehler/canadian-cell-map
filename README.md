# Canadian Cell Map

Interactive map of Canadian cellular towers built from ISED's monthly [Terrestrial Spectrum Licence Site Data Extract](https://ised-isde.canada.ca/site/spectrum-management-system/en/download-sms-data), with directional sector lobes, terrain-aware signal modeling, and automated monthly deployment tracking.

## What's included

- **Automated monthly ISED ETL (`etl/`)**: Checks `Site_Data_Extract_FX.zip` via HTTP `ETag`/`Last-Modified`, normalizes mixed power units (W vs. dBm) and downtilt signs, clusters colocated carriers within 25 m, builds PMTiles vector tiles + 0.25° spatial detail shards, and generates a monthly deployment changelog.
- **Fixed wireless kept apart from mobile**: Classifies fixed wireless and private network cells (Rogers Seaside Wireless, Bell Wireless Home Internet, Xplore, Cogeco, WBS licences, private LTE) in `etl/service.py`, so they never count as mobile towers or mobile coverage. They are hidden on the map until the `Fixed wireless` switch is on.
- **Directionality & downtilt visualization**: Draws 3GPP-shaped radiation lobes from filed azimuth, horizontal beamwidth, frequency band, and EIRP, along with vertical downtilt ground-strike arcs and an interactive 360° sector rose.
- **Terrain-aware signal & pin testing**: Fetches public 30 m AWS Terrarium elevation tiles in a Web Worker to compute knife-edge terrain diffraction, first Fresnel zone clearance, estimated RSRP, and bandwidth/MIMO capacity scores for any selected tower or dropped pin in Canada.
- **Monthly deployment updates**: Compares consecutive monthly snapshots to highlight new, 5G-upgraded, and removed sites (and uses recent 30-day `date_last_changed` filings on initial bootstrap).

## Local setup

```bash
# 1. Install frontend dependencies
pnpm install

# 2. Create Python ETL environment
uv venv .venv
uv pip install --python .venv/bin/python -e "etl[dev]"

# 3. Download ISED data and build tiles + shards (~1 min)
.venv/bin/python etl/build_data.py

# 4. Start local preview
pnpm dev
```

## Tests

```bash
pnpm typecheck
pnpm test
.venv/bin/pytest
```

## Automated deployment

`.github/workflows/update-data.yml` checks ISED daily via HTTP `HEAD` and rebuilds + deploys automatically whenever a new monthly extract is published:

1. Enable **Settings → Pages → Source: GitHub Actions** once on the repository.
2. *(Optional)* To mirror `public/data/` to Cloudflare R2, set `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `R2_BUCKET` repository secrets and `PUBLISHED_DATA_URL` as a repository variable.

## License

MIT
