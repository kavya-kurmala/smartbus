# SmartBus – live bus tracking, works anywhere

Run (Node 18+, no npm install needed):

    node server.js          # http://localhost:3000

| URL | Who | What |
|---|---|---|
| `/` | Passenger | Search any place or use your location; buses coming to you; nearby stops; live map, ETA, alerts |
| `/driver` | Driver | Register your bus, pick any start + destination, share GPS, report incidents |
| `/admin` | Operator | Fleet table (password `admin123`) |

## Using it on a phone (location needs https)
Phones only allow location on **https** pages, so `http://192.168.x.x:3000` will NOT get your location. Easiest fix (free, ~2 min):
1. Start the server: `node server.js` (leave it running).
2. In a second terminal install and run a tunnel:
   - Windows: `winget install Cloudflare.cloudflared`, close and reopen the terminal, then
   - `cloudflared tunnel --url http://localhost:3000`
3. It prints a link like `https://something.trycloudflare.com`. Open that link on your phone (passenger page `/`, driver page `/driver`) and tap "Allow" when asked for location.
The link changes each time you restart the tunnel. For a permanent link, deploy the folder to any Node host (Render, Railway, Fly.io...), which gives you https automatically.
Alternative: run with your own certificate: `HTTPS_KEY=key.pem HTTPS_CERT=cert.pem node server.js` (phones will show a warning for self-signed certificates).

## How "anywhere" works
- **Places**: OpenStreetMap Nominatim (search + "what's here" lookup)
- **Bus stops**: OpenStreetMap via Overpass (nearby stops, and stops along a driver's route)
- **Road routes**: OSRM (a trip follows real roads, not straight lines)
- **Live buses**: a driver starts a trip between any two places and shares GPS. Passengers see any bus whose route
  passes near them and heads the right way. Without a driver sharing GPS there is no live bus (SmartBus does not invent buses).

The 4 built-in buses around Chirala/Ongole/Bapatla are a simulated demo (`SIMULATE=0` turns them off).

## Config (env vars)
`PORT`, `ADMIN_PASSWORD`, `JWT_SECRET`, `SIMULATE`, `DATA_DIR`,
`NOMINATIM_URL`, `OVERPASS_URL`, `OSRM_URL` (point these at your own servers for production).

## Before real use
The free public map servers are for light use only (Nominatim ≈ 1 request/second, no heavy traffic).
For a real launch: self-host them or use a paid provider (Mapbox, Google, Geoapify...), serve over HTTPS
(phones only share GPS over HTTPS), change `ADMIN_PASSWORD` and `JWT_SECRET`, and move accounts to a real database.
Driver accounts are saved in `data/store.json` (PINs are hashed). Live trips are kept in memory.
