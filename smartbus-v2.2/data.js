// Seed data. IMPORTANT: stop coordinates are APPROXIMATE placeholders for the demo.
// Replace with surveyed stop locations (or import GTFS) before real use.
const S = (id, name, lat, lng) => ({ id, name, lat, lng });

const ROUTES_SEED = [
  {
    id: 'R1', number: '27', name: 'Chirala → Ongole',
    stops: ['chirala', 'vetapalem', 'chinaganjam', 'ongole-bypass', 'ongole'],
    stopData: [
      S('chirala', 'Chirala Bus Stand', 15.8236, 80.3524),
      S('vetapalem', 'Vetapalem', 15.7890, 80.3070),
      S('chinaganjam', 'Chinaganjam', 15.7000, 80.2200),
      S('ongole-bypass', 'Ongole Bypass Junction', 15.5500, 80.0900),
      S('ongole', 'Ongole Bus Stand', 15.5057, 80.0499),
    ],
  },
  {
    id: 'R2', number: '12', name: 'Chirala → Bapatla',
    stops: ['chirala', 'karamchedu', 'pittalavani', 'bapatla'],
    stopData: [
      S('karamchedu', 'Karamchedu', 15.8700, 80.3900),
      S('pittalavani', 'Pittalavanipalem', 15.8900, 80.4400),
      S('bapatla', 'Bapatla Bus Stand', 15.9040, 80.4670),
    ],
  },
];

// startFraction: where along the route the simulated bus starts (0..1)
const BUSES_SEED = [
  { id: 'b1', plate: 'AP 27 TX 1234', type: 'Express', routeId: 'R1', startFraction: -0.12, initialDelayMin: 0 },
  { id: 'b2', plate: 'AP 27 TX 5678', type: 'Ordinary', routeId: 'R1', startFraction: 0.55, initialDelayMin: 6 },
  { id: 'b3', plate: 'AP 27 Z 4021', type: 'Ordinary', routeId: 'R1R', startFraction: -0.10, initialDelayMin: 0 },
  { id: 'b4', plate: 'AP 27 TZ 9090', type: 'Palle Velugu', routeId: 'R2', startFraction: -0.15, initialDelayMin: 0 },
];

// Demo driver logins (replace with real accounts + hashed PINs in production)
const DRIVERS = [
  { id: 'D101', pin: '1234', name: 'Ravi Kumar', busId: 'b1' },
  { id: 'D102', pin: '1234', name: 'Suresh Babu', busId: 'b2' },
  { id: 'D103', pin: '1234', name: 'Anil Reddy', busId: 'b3' },
  { id: 'D104', pin: '1234', name: 'Venkat Rao', busId: 'b4' },
];

module.exports = { ROUTES_SEED, BUSES_SEED, DRIVERS };
