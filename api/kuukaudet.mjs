// Laskee 12 viimeisen täyden kuukauden toteutuneet pörssisähkön keskihinnat, snt/kWh sis. alv.
// yo = klo 22–7, vrk = kaikki tunnit. Lähde: sahkotin.fi (€/MWh ilman veroa).
const ALV = 1.255;
const muoto = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Helsinki", year: "numeric", month: "2-digit", hour: "2-digit", hourCycle: "h23"
});
const paikallinen = t => {
  const o = {};
  for (const p of muoto.formatToParts(t)) o[p.type] = p.value;
  return { kk: `${o.year}-${o.month}`, h: Number(o.hour) };
};

export function kuukaudetCsv(csv, nyt) {
  const [v, k] = paikallinen(nyt).kk.split("-").map(Number);
  const halutut = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(v, k - 1 - 12 + i, 1));
    return { kk: d.toISOString().slice(0, 7), tunteja: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate() * 24 };
  });
  const s = new Map(halutut.map(h => [h.kk, { yo: 0, yoN: 0, vrk: 0, n: 0 }]));
  for (const rivi of csv.trim().split(/\r?\n/).slice(1)) {
    const [aika, arvo] = rivi.split(",");
    const t = Date.parse(aika), hinta = Number(arvo);
    if (!Number.isFinite(t) || arvo === undefined || arvo.trim() === "" || !Number.isFinite(hinta)) continue;
    const { kk, h } = paikallinen(t), x = s.get(kk);
    if (!x) continue;
    x.vrk += hinta; x.n++;
    if (h >= 22 || h < 7) { x.yo += hinta; x.yoN++; }
  }
  const snt = x => Math.round(x / 10 * ALV * 1000) / 1000;
  return halutut.map(({ kk, tunteja }) => {
    const x = s.get(kk);
    if (x.n < tunteja * .95) throw new Error(`Kuukauden ${kk} hinnoista puuttuu osa (${x.n}/${tunteja})`);
    return { kk, yo: snt(x.yo / x.yoN), vrk: snt(x.vrk / x.n) };
  });
}

export async function GET() {
  try {
    const nyt = new Date();
    const alku = new Date(Date.UTC(nyt.getUTCFullYear() - 1, nyt.getUTCMonth() - 1, 28));
    const vastaus = await fetch(`https://sahkotin.fi/prices.csv?start=${alku.toISOString()}&end=${nyt.toISOString()}`, { signal: AbortSignal.timeout(9000) });
    if (!vastaus.ok) throw new Error("sahkotin.fi vastasi " + vastaus.status);
    return Response.json({ kuukaudet: kuukaudetCsv(await vastaus.text(), nyt) }, {
      headers: { "Cache-Control": "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800" }
    });
  } catch (e) {
    console.error(e);
    return Response.json({ virhe: "Kuukausihintoja ei saatu haettua" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
