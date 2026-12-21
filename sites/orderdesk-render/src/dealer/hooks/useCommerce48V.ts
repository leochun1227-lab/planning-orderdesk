import {useEffect, useState} from "react";
import {commerceKey, configurationRoot, vehicleConfigurationFacts} from "@dealer/lib/commerceConfiguration.mjs";

const cache = new Map<string, {has48V: boolean; expires: number}>();

export function useCommerce48V(rows: ReadonlyArray<{chassis: string}>) {
  const selection = JSON.stringify([...new Set(rows.map(row => row.chassis).filter(Boolean))].sort());
  const [matches, setMatches] = useState<Set<string>>(new Set());

  useEffect(() => {
    const controller = new AbortController();
    const chassisNumbers: string[] = JSON.parse(selection);
    const confirmed = new Set<string>();
    const pending: string[] = [];
    for (const chassis of chassisNumbers) {
      const cached = cache.get(commerceKey(chassis));
      if (!cached || cached.expires <= Date.now()) pending.push(chassis);
      else if (cached.has48V) confirmed.add(chassis);
    }
    setMatches(new Set(confirmed));

    async function load() {
      for (let i = 0; i < pending.length && !controller.signal.aborted; i += 12) {
        const found = await Promise.all(pending.slice(i, i + 12).map(async chassis => {
          const key = commerceKey(chassis);
          try {
            const response = await fetch(configurationRoot + "/" + encodeURIComponent(key) + ".json", {
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
            });
            if (!response.ok) return;
            const {has48V} = vehicleConfigurationFacts(await response.json());
            cache.set(key, {has48V, expires: Date.now() + 600000});
            if (has48V) return chassis;
          } catch {
            // An unavailable document gives no evidence of a fitted 48V system.
          }
        }));
        if (controller.signal.aborted) return;
        if (found.some(Boolean)) {
          for (const chassis of found) if (chassis) confirmed.add(chassis);
          setMatches(new Set(confirmed));
        }
      }
    }
    void load();
    return () => controller.abort();
  }, [selection]);
  return matches;
}
