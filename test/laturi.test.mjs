// Aja: node --test
import test from "node:test";
import assert from "node:assert/strict";
import { aikatauluiksi, lahetettava, kasittele } from "../api/laturi.mjs";

const T = s => Date.parse(s);
const env = { WALLBOX_EMAIL: "a@b.fi", WALLBOX_SALASANA: "ä:x", LATURI_KOODI: "koodi1234" };
const OMA = { uid: "U1", id: 0, enable: false, start: "2000", stop: "0400", days: { monday: true }, max_current: 1, max_energy: null, name: null, type: 0, repeat: 1, target: { type: 0, value: 0 }, created_at: 4e9 };

// Jäljittelee Wallboxia PR 82:n havaintojen mukaan
function palvelin({ lista = [OMA], hiljainen = false, laturit = [{ id: 42, name: "Pulsar Max" }], kirjautuminen = 200, tila = {} } = {}) {
  const p = { lista: structuredClone(lista), lahetetyt: [], kutsuja: 0 };
  globalThis.fetch = async (osoite, a = {}) => {
    p.kutsuja++;
    const { pathname: polku, host } = new URL(osoite), json = (o, s = 200) => Response.json(o, { status: s });
    if (host === "user-api.wall-box.com") {
      assert.equal(Buffer.from(a.headers.Authorization.slice(6), "base64").toString(), "a@b.fi:ä:x");
      return json({ data: { attributes: { token: "tok" } } }, kirjautuminen);
    }
    assert.equal(a.headers.Authorization, "Bearer tok");
    if (polku === "/v3/chargers/groups") return json({ result: { groups: [{ chargers: laturit }] } });
    if (polku === "/chargers/status/42") return json(tila);
    assert.equal(polku, "/chargers/42/schedules");
    if (a.method !== "POST") return json({ schedules: p.lista, lastSchedule: 5 });
    const { schedules } = JSON.parse(a.body);
    p.lahetetyt.push(schedules);
    if (!hiljainen) p.lista = schedules.map(s => {
      const v = p.lista.find(x => x.id === s.id);
      return s.uid || (v && v.created_at >= s.created_at) ? v : { ...s, uid: "uusi" + s.id };
    }).filter(Boolean);
    return json({ error: false, status: 200 });
  };
  return p;
}
const pyyda = async (b, e = env) => {
  const v = await kasittele(new Request("https://x/", { method: "POST", body: JSON.stringify({ koodi: "koodi1234", ...b }) }), e, async () => {});
  return [v.status, await v.json()];
};
const jakso = (h = 1) => ({ alku: Date.now() + h * 3600e3, loppu: Date.now() + (h + 1) * 3600e3 });

test("Suomen aika muuttuu UTC:ksi, myös vuorokauden vaihteessa ja kesäajassa", () => {
  const [a] = aikatauluiksi([{ alku: T("2026-12-31T00:30+02:00"), loppu: T("2026-12-31T03:00+02:00") }], T("2026-12-30T12:00Z"));
  assert.equal(a.start + a.stop, "22300100");
  assert.deepEqual(Object.keys(a.days).filter(d => a.days[d]), ["wednesday"]);
  const [k] = aikatauluiksi([{ alku: T("2026-07-01T04:00+03:00"), loppu: T("2026-07-01T05:00+03:00") }], T("2026-06-30T12:00Z"));
  assert.equal(k.start + k.stop, "01000200");
});
test("Kelvottomat jaksot hylätään", () => {
  const nyt = T("2026-12-30T12:00Z"), j = (a, l) => ({ alku: nyt + a * 3600e3, loppu: nyt + l * 3600e3 });
  for (const v of [[], null, [{}], [null], [j(2, 1)], [j(0, 24)], [j(-3, -1)], [j(100, 101)], Array.from({ length: 11 }, (_, i) => j(2 * i, 2 * i + 1))])
    assert.throws(() => aikatauluiksi(v, nyt));
});
test("Omat ajastukset säilyvät ja aikaleima on aina uudempi", () => {
  const { schedules } = lahetettava({ schedules: [OMA, { ...OMA, id: 12 }] }, [], 42, 1000);
  assert.deepEqual(schedules.map(s => s.id), [0]);
  assert.equal(schedules[0].created_at, 4e9 + 1);
  assert.equal(schedules[0].enable, false);
  assert.ok(!("uid" in schedules[0]));
});
test("Lähetys, uusi lähetys ja poisto", async () => {
  const p = palvelin();
  assert.deepEqual(await pyyda({ toiminto: "laheta", jaksot: [jakso(1), jakso(5)] }), [200, { laturi: "Pulsar Max", omia: 2, huomiot: [] }]);
  assert.deepEqual(p.lista.map(s => s.id), [0, 10, 11]);
  assert.equal((await pyyda({ toiminto: "laheta", jaksot: [jakso(3)] }))[1].omia, 1);
  assert.deepEqual(p.lista.map(s => s.id), [0, 10]);
  assert.equal((await pyyda({ toiminto: "poista" }))[1].omia, 0);
  assert.deepEqual(p.lista.map(s => s.id), [0]);
});
test("Tilan haku ei muuta mitään ja kertoo huomiot", async () => {
  const p = palvelin({ lista: [{ ...OMA, enable: true }], tila: { status_id: 0, config_data: { locked: 1 } } });
  const [, v] = await pyyda({ toiminto: "tila" });
  assert.equal(v.huomiot.length, 3);
  assert.equal(p.lahetetyt.length, 0);
});
test("Hiljaa hylätty lähetys huomataan", async () => {
  palvelin({ hiljainen: true });
  const [s, v] = await pyyda({ toiminto: "laheta", jaksot: [jakso()] });
  assert.equal(s, 502); assert.match(v.virhe, /ei näy laturilla/);
});
test("Väärä koodi, puuttuvat asetukset ja tuntematon toiminto eivät kutsu Wallboxia", async () => {
  const p = palvelin();
  assert.equal((await pyyda({ toiminto: "tila", koodi: "vaara" }))[0], 401);
  assert.equal((await pyyda({ toiminto: "tila", koodi: 5 }))[0], 401);
  assert.equal((await pyyda({ toiminto: "tila" }, {}))[0], 503);
  assert.equal((await pyyda({ toiminto: "tila", koodi: "1234" }, { ...env, LATURI_KOODI: "1234" }))[0], 503);
  assert.equal((await pyyda({ toiminto: "muu" }))[0], 400);
  assert.equal(p.kutsuja, 0);
});
test("Tuntematon aikataulumuoto ei johda lähetykseen, tunnusvirhe ja useat laturit kerrotaan", async () => {
  let p = palvelin(); p.lista = undefined;
  assert.equal((await pyyda({ toiminto: "poista" }))[0], 502);
  assert.equal(p.lahetetyt.length, 0);
  palvelin({ kirjautuminen: 401 });
  assert.match((await pyyda({ toiminto: "tila" }))[1].virhe, /tunnuksia/);
  palvelin({ laturit: [{ id: 42, name: "A" }, { id: 43, name: "B" }] });
  assert.match((await pyyda({ toiminto: "tila" }))[1].virhe, /43 \(B\)/);
  assert.equal((await pyyda({ toiminto: "tila" }, { ...env, WALLBOX_LATURI: "42" }))[0], 200);
});
