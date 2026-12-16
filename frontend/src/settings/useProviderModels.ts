import { useRef, useState } from 'react';
import { api, type RuntimeSettings } from '../api/client';
import { useI18n } from '../i18n/I18nProvider';
import { isBuiltInProviderName, isOllamaCloudProvider, runtimeProvider } from '../modelCatalog';
import type { ModelProviderDescriptor, OllamaModelLoadState } from './sections/types';

type ProviderOrigin = { builtIn: boolean; connection?: ModelProviderDescriptor };
const emptyList: OllamaModelLoadState = { models: [], loading: false, loaded: false, error: null };

// Discovery uses the saved connection by name. A rename can still use the
// original name until save. A changed endpoint, protocol or key cannot.
export function useProviderModels(settings: RuntimeSettings | null, secrets: Record<number, string>) {
  const { t } = useI18n();
  const [origins, setOrigins] = useState<ProviderOrigin[]>([]);
  const [lists, setLists] = useState<OllamaModelLoadState[]>([]);
  const generation = useRef(0);

  const visible: Record<number, OllamaModelLoadState> = {};
  if (settings) {
    settings.ai.providers.forEach((entry, index) => {
      const provider = runtimeProvider(settings.ai, entry);
      const connection = origins[index]?.connection;
      if (!connection || provider.kind !== connection.kind ||
          provider.base_url.trim() !== connection.base_url.trim() || secrets[index]?.trim()) {
        visible[index] = { ...emptyList, requiresSave: true };
      } else if (lists[index]) {
        visible[index] = lists[index];
      }
    });
  }

  function load(index: number, name: string) {
    const id = generation.current;
    const apply = (next: Partial<OllamaModelLoadState>) => {
      if (id !== generation.current) return;
      setLists((current) => {
        const updated = [...current];
        updated[index] = { ...emptyList, ...current[index], ...next };
        return updated;
      });
    };
    apply({ loading: true, error: null });
    void api.ollamaModels(name).then(
      (data) => apply({ loading: false, loaded: true, models: data.models, error: null }),
      (err: unknown) => apply({
        loading: false,
        loaded: true,
        error: err instanceof Error && err.message ? err.message : t('settings.ollama.load_error')
      })
    );
  }

  function saved(response: RuntimeSettings, prepared: RuntimeSettings) {
    generation.current++;
    const sources = prepared.ai.providers.map((provider) => {
      const original = response.ai.providers.find((entry) => entry.name === provider.name);
      return {
        builtIn: isBuiltInProviderName(provider.name),
        connection: original && runtimeProvider(response.ai, original)
      };
    });
    setOrigins(sources);
    setLists([]);
    sources.forEach(({ connection }, index) => {
      if (connection?.kind === 'ollama' && connection.enabled && !isOllamaCloudProvider(connection)) {
        load(index, connection.name);
      }
    });
  }

  function refresh(index: number) {
    const source = origins[index]?.connection;
    if (source && !visible[index]?.requiresSave) load(index, source.name);
  }

  function remove(index: number) {
    // Outstanding responses still refer to the old indices. Re-start the
    // unaffected requests at their new positions.
    generation.current++;
    setOrigins((current) => current.filter((_, other) => other !== index));
    setLists((current) => {
      const next = [...current];
      next.splice(index, 1);
      return next;
    });
    origins.forEach(({ connection }, other) => {
      if (other !== index && connection && lists[other]?.loading) {
        load(other > index ? other - 1 : other, connection.name);
      }
    });
  }

  return {
    visible, saved, refresh, remove,
    savedConnectionName: (index: number) =>
      visible[index]?.requiresSave ? undefined : origins[index]?.connection?.name,
    builtIn: (index: number) => origins[index]?.builtIn ?? false
  };
}
