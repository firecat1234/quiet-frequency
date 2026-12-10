# Quiet Frequency

Explore Spotify listening history, compare tracks and artists, and draft a playlist without modifying your Spotify account.

Run locally with Python 3:

```sh
python -m http.server 8000 --bind 127.0.0.1
```

Visit http://127.0.0.1:8000/ and try the fictional sample, or import your Spotify listening-history JSON or Extended Streaming History ZIP. The app processes imports in your browser. If you choose **Remember this import**, it stores a local copy in that browser's IndexedDB. It does not create playlists on Spotify; you can export your shortlist as CSV.

Do not commit your Spotify export. This repository includes only app code and fictional sample data. No deployment is configured.
