// Lähettää latausjaksot Wallbox-laturin aikatauluksi Wallboxin pilvipalvelun kautta.
// Rajapinta on epävirallinen: https://github.com/cliviu74/wallbox (aikataulujen säännöt: PR 82).
//
// Vercelin ympäristömuuttujat:
//   WALLBOX_EMAIL, WALLBOX_SALASANA  myWallbox-tili
//   LATURI_KOODI                     itse keksitty lähetyskoodi, vähintään 8 merkkiä
//   WALLBOX_LATURI                   laturin numero, tarvitaan vain, jos tilillä on useita latureita
import { createHash, timingSafeEqual } from "node:crypto";

const KIRJAUTUMINEN = "https://user-api.wall-box.com/users/signin", API = "https://api.wall-box.com/";
const MINUUTTI = 60e3, VRK = 24 * 3600e3;
const PAIVAT = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const KENTAT = ["id", "enable", "start", "stop", "days", "max_current", "type", "repeat", "target"];
// Laturissa on paikat 0–19. Laskuri käyttää vain paikkoja 10–19, muut ovat käyttäjän omia ajastuksia.
export const OMAT_ALKU = 10, OMIA = 10;
const oma = a => a.id >= OMAT_ALKU;

class Virhe extends Error {
  constructor(viesti, tila = 400) { super(viesti); this.tila = tila; }
}

/* ---------- Muunnokset (ei verkkoa, helppo testata) ---------- */
// Laturi tallentaa kellonajat UTC-aikana. Myös viikonpäivä on tässä alkuhetken UTC-päivä.
export function aikatauluiksi(jaksot, nyt) {
  if (!Array.isArray(jaksot) || !jaksot.length) throw new Virhe("Lähetettäviä latausjaksoja ei ole.");
  const hhmm = t => new Date(t).toISOString().slice(11, 16).replace(":", "");
  const tulevat = jaksot.map(j => {
    const alku = Math.floor(j?.alku / MINUUTTI) * MINUUTTI, loppu = Math.ceil(j?.loppu / MINUUTTI) * MINUUTTI;
    if (!Number.isFinite(alku) || !Number.isFinite(loppu) || loppu <= alku || alku > nyt + 3 * VRK) throw new Virhe("Latausjakson aika on virheellinen.");
    if (loppu - alku >= VRK) throw new Virhe("Yli vuorokauden jaksoa ei voi ajastaa laturiin.");
    return { alku, loppu };
  }).filter(j => j.loppu > nyt);
  if (!tulevat.length) throw new Virhe("Latausjaksot ovat jo menneet. Päivitä sivu.");
  if (tulevat.length > OMIA) throw new Virhe(`Laturiin mahtuu enintään ${OMIA} jaksoa. Valitse Hae halvin -kohdasta Tunnit tai Yhtäjaksoinen.`);
  return tulevat.map((j, i) => ({
    id: OMAT_ALKU + i, enable: true, start: hhmm(j.alku), stop: hhmm(j.loppu),
    days: Object.fromEntries(PAIVAT.map((p, n) => [p, n === new Date(j.alku).getUTCDay()])),
    max_current: 1, type: 0, repeat: 1, target: { type: 0, value: 0 }
  }));
}

// Lähetys korvaa koko listan, joten käyttäjän omat ajastukset lähetetään mukana.
// Palvelin ohittaa hiljaa rivin, jolla on tuttu uid tai jonka created_at ei ole tallennettua uudempi.
export function lahetettava(nykyiset, uudet, laturi, nyt) {
  const vanhat = nykyiset.schedules || [];
  const created_at = Math.max(Math.floor(nyt / 1000), (nykyiset.lastSchedule || 0) + 1, ...vanhat.map(a => (a.created_at || 0) + 1));
  return {
    schedules: [...vanhat.filter(a => !oma(a)), ...uudet].map(a => ({
      ...Object.fromEntries(KENTAT.filter(k => a[k] != null).map(k => [k, a[k]])),
      enable: !!a.enable, created_at, chargerId: laturi
    }))
  };
}

const tunniste = a => [a.id, !!a.enable, a.start, a.stop, ...PAIVAT.map(p => +!!a.days?.[p])].join();
// Vastaus 200 ei kerro, tallentuiko muutos, joten laturin lista luetaan takaisin ja verrataan
export const samat = (a, b) => a.length === b.length && new Set([...a, ...b].map(tunniste)).size === a.length;

/* ---------- Wallbox ---------- */
async function kutsu(osoite, asetukset) {
  let v;
  try { v = await fetch(osoite, { ...asetukset, signal: AbortSignal.timeout(8000) }); }
  catch { throw new Virhe("Wallboxin palvelu ei vastaa. Yritä hetken päästä uudelleen.", 502); }
  if (!v.ok) {
    console.error("Wallbox", new URL(osoite).pathname, v.status);
    if (osoite === KIRJAUTUMINEN && [400, 401, 403, 404].includes(v.status)) throw new Virhe("Wallbox ei hyväksynyt tunnuksia. Tarkista WALLBOX_EMAIL ja WALLBOX_SALASANA Vercelissä.", 502);
    throw new Virhe(`Wallboxin palvelu vastasi virheellä ${v.status}.`, 502);
  }
  try { return await v.json(); } catch { throw new Virhe("Wallboxin vastausta ei voitu lukea.", 502); }
}

async function yhdista(env) {
  const tunnus = Buffer.from(`${env.WALLBOX_EMAIL}:${env.WALLBOX_SALASANA}`).toString("base64");
  const k = await kutsu(KIRJAUTUMINEN, { headers: { Authorization: `Basic ${tunnus}`, Partner: "wallbox", Accept: "application/json" } });
  const token = k?.data?.attributes?.token;
  if (!token) throw new Virhe("Wallbox-kirjautuminen ei onnistunut.", 502);
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json;charset=UTF-8" };
  const hae = (polku, body) => kutsu(API + polku, body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers });

  const ryhmat = await hae("v3/chargers/groups");
  const laturit = (ryhmat?.result?.groups || []).flatMap(r => r.chargers || []);
  const valittu = env.WALLBOX_LATURI ? laturit.find(l => String(l.id) === env.WALLBOX_LATURI.trim()) : laturit[0];
  if (!valittu) throw new Virhe("Wallbox-tililtä ei löytynyt laturia.", 502);
  if (!env.WALLBOX_LATURI && laturit.length > 1) throw new Virhe(`Tilillä on useita latureita. Lisää Verceliin WALLBOX_LATURI, jokin näistä: ${laturit.map(l => `${l.id} (${l.name})`).join(", ")}.`, 502);
  return { id: valittu.id, nimi: String(valittu.name || "Laturi"), hae };
}

async function luettele(laturi) {
  const a = await laturi.hae(`chargers/${laturi.id}/schedules`);
  // Tuntematonta muotoa ei tulkita tyhjäksi listaksi, ettei lähetys pyyhi olemassa olevia ajastuksia
  if (!Array.isArray(a?.schedules)) throw new Virhe("Wallbox palautti aikataulut tuntemattomassa muodossa. Mitään ei muutettu.", 502);
  return a;
}

async function huomiot(laturi, aikataulut) {
  const h = [];
  const paalla = aikataulut.filter(a => !oma(a) && a.enable).length;
  if (paalla) h.push(`Laturissa on päällä myös ${paalla === 1 ? "yksi oma ajastuksesi" : `${paalla} omaa ajastustasi`}. Se lataa myös niiden aikana.`);
  try {
    const t = await laturi.hae(`chargers/status/${laturi.id}`);
    if (t.status_id === 0 || t.status_id === 163) h.push("Laturi ei ole nyt verkossa. Aikataulu siirtyy siihen vasta, kun yhteys palaa.");
    if (t.config_data?.locked === 1) h.push("Laturi on lukittu. Avaa lukitus, muuten lataus ei ala.");
  } catch { /* tila on vain lisätieto */ }
  return h;
}

async function suorita({ toiminto, jaksot }, env, odota) {
  if (!["tila", "laheta", "poista"].includes(toiminto)) throw new Virhe("Tuntematon toiminto.");
  const uudet = toiminto === "laheta" ? aikatauluiksi(jaksot, Date.now()) : [];
  const laturi = await yhdista(env);
  let a = await luettele(laturi);
  if (toiminto !== "tila") {
    const tavoite = lahetettava(a, uudet, laturi.id, Date.now());
    await laturi.hae(`chargers/${laturi.id}/schedules`, tavoite);
    for (let i = 0; ; i++) {
      a = await luettele(laturi);
      if (samat(a.schedules, tavoite.schedules)) break;
      if (i === 2) throw new Virhe("Wallbox otti lähetyksen vastaan, mutta aikataulu ei näy laturilla. Tarkista ajastukset Wallbox-sovelluksesta.", 502);
      await odota(1500);
    }
  }
  return { laturi: laturi.nimi, omia: a.schedules.filter(oma).length, huomiot: await huomiot(laturi, a.schedules) };
}

/* ---------- HTTP ---------- */
const kaytossa = env => !!(env.WALLBOX_EMAIL && env.WALLBOX_SALASANA && env.LATURI_KOODI?.length >= 8);
const tiiviste = s => createHash("sha256").update(String(s)).digest();
const vastaa = (o, status = 200) => Response.json(o, { status, headers: { "Cache-Control": "no-store" } });

export async function kasittele(pyynto, env, odota = ms => new Promise(r => setTimeout(r, ms))) {
  if (!kaytossa(env)) return vastaa({ virhe: "Laturin yhteyttä ei ole otettu käyttöön." }, 503);
  let b;
  try { b = await pyynto.json(); } catch { b = null; }
  if (!b || typeof b !== "object") return vastaa({ virhe: "Virheellinen pyyntö." }, 400);
  if (typeof b.koodi !== "string" || !timingSafeEqual(tiiviste(b.koodi), tiiviste(env.LATURI_KOODI))) {
    await odota(1500);   // hidastaa arvailua
    return vastaa({ virhe: "Väärä lähetyskoodi." }, 401);
  }
  try { return vastaa(await suorita(b, env, odota)); }
  catch (e) {
    if (e instanceof Virhe) return vastaa({ virhe: e.message }, e.tila);
    console.error(e);
    return vastaa({ virhe: "Lähetys epäonnistui odottamattomasta syystä." }, 500);
  }
}

export const GET = () => vastaa({ kaytossa: kaytossa(process.env) });
export const POST = pyynto => kasittele(pyynto, process.env);
