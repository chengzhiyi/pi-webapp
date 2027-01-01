import assert from "node:assert/strict";
import test from "node:test";
import {
  applyTokenHashChange,
  parseTokenHash,
  resetAccessTokenCacheForTest,
} from "../../src/client/bridge/access-token.ts";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };
}

test("parseTokenHash recognizes 32-char tokens and token.grant pairs while ignoring ordinary anchor hashes", () => {
  const token = "bYa5oQw0uXxOSAgqn98JS7TxeJ3FuUN8";
  const grant = "A".repeat(43);
  assert.deepEqual(parseTokenHash(`#${token}`), { token, grant: null });
  assert.deepEqual(parseTokenHash(`#${token}.${grant}`), { token, grant });
  assert.equal(parseTokenHash("#section-1"), null);
  assert.equal(parseTokenHash("#"), null);
  assert.equal(parseTokenHash(""), null);
});

test("applyTokenHashChange updates sessionStorage, strips hash, and reloads only when a new valid token arrives", () => {
  resetAccessTokenCacheForTest();
  const storage = memoryStorage();
  let stripped = 0;
  let reloaded = 0;

  const tokenA = "bYa5oQw0uXxOSAgqn98JS7TxeJ3FuUN8";
  const tokenB = "-KXBT6SjkYHksCcIresq5w8O3fPKNcCC";
  const grantB = "g".repeat(43);

  // First valid token triggers update + strip + reload
  const changed1 = applyTokenHashChange(`#${tokenA}`, {
    storage,
    stripHash: () => { stripped += 1; },
    reload: () => { reloaded += 1; },
  });
  assert.equal(changed1, true);
  assert.equal(storage.getItem("pi-web-token"), tokenA);
  assert.equal(storage.getItem("pi-web-local-files"), null);
  assert.equal(stripped, 1);
  assert.equal(reloaded, 1);

  // Same token does not trigger a redundant reload
  const changedSame = applyTokenHashChange(`#${tokenA}`, {
    storage,
    stripHash: () => { stripped += 1; },
    reload: () => { reloaded += 1; },
  });
  assert.equal(changedSame, false);
  assert.equal(stripped, 2);
  assert.equal(reloaded, 1);

  // Ordinary anchor hash does not overwrite token or reload
  const changedAnchor = applyTokenHashChange("#heading-intro", {
    storage,
    stripHash: () => { stripped += 1; },
    reload: () => { reloaded += 1; },
  });
  assert.equal(changedAnchor, false);
  assert.equal(storage.getItem("pi-web-token"), tokenA);
  assert.equal(reloaded, 1);

  // Pasting a restarted server's token + local grant pair updates both and reloads
  const changed2 = applyTokenHashChange(`#${tokenB}.${grantB}`, {
    storage,
    stripHash: () => { stripped += 1; },
    reload: () => { reloaded += 1; },
  });
  assert.equal(changed2, true);
  assert.equal(storage.getItem("pi-web-token"), tokenB);
  assert.equal(storage.getItem("pi-web-local-files"), grantB);
  assert.equal(reloaded, 2);
});
