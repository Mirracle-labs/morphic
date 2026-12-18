import type { Dispatch, FormEvent, SetStateAction } from 'react';
import type { ProviderDeletePreview, ProviderModelAction } from '@morphic/db/catalog-delete';
import type { CatalogResult } from '@/lib/provider-catalog';
import type { useTranslation } from '@/lib/i18n';
import type { useTableSearch } from '@/lib/table-search';
import { GATEWAY_PROVIDERS } from '@/lib/gateway-providers';

export interface ProviderRow {
  id: string;
  name: string;
  baseUrl: string;
  hasEncryptedCredential: boolean;
  /** Stored keys, masked, in stored order, with the id used to remove one. */
  keyHints: { id: string; hint: string }[];
  credentialReference: string | null;
  status: 'active' | 'disabled';
}

export interface ProviderStat {
  providerName: string;
  totalRequests: number;
  errorRequests: number;
}

export const POPULAR_PRESETS = GATEWAY_PROVIDERS.map((p) => ({ name: p.key, label: p.label, baseUrl: p.baseUrl }));

export type ProviderModalMode = 'add' | 'edit' | 'delete' | null;
export type PopularPreset = (typeof POPULAR_PRESETS)[number];
export type Translate = ReturnType<typeof useTranslation>['t'];

export interface ProviderFormData {
  id: string;
  name: string;
  baseUrl: string;
  credential: string;
  status: 'active' | 'disabled';
}

export interface ProviderFormModalProps {
  modalMode: ProviderModalMode;
  isPending: boolean;
  closeModal: () => void;
  preview: CatalogResult | null;
  formData: ProviderFormData;
  handleSelectPreset: (preset: PopularPreset) => void;
  handleSubmitForm: (e: FormEvent<HTMLFormElement>) => void;
  setFormData: Dispatch<SetStateAction<ProviderFormData>>;
  selectedProvider: ProviderRow | null;
  handleRemoveKey: (provider: ProviderRow, key: { id: string; hint: string }) => void;
  handlePreview: () => Promise<void>;
  previewing: boolean;
}

export interface ProviderDeleteModalProps {
  modalMode: ProviderModalMode;
  selectedProvider: ProviderRow | null;
  isPending: boolean;
  closeModal: () => void;
  t: Translate;
  deletePreviewLoading: boolean;
  deletePreviewError: string | null;
  deletePreview: ProviderDeletePreview | null;
  modelChoices: Record<string, ProviderModelAction>;
  setModelChoices: Dispatch<SetStateAction<Record<string, ProviderModelAction>>>;
  handleConfirmDelete: () => void;
  canConfirmProviderDelete: boolean;
}

export interface ProvidersTableProps {
  search: ReturnType<typeof useTableSearch<ProviderRow>>;
  t: Translate;
  handleToggle: (provider: ProviderRow) => void;
  isPending: boolean;
  handleOpenEdit: (provider: ProviderRow) => void;
  handleOpenDelete: (provider: ProviderRow) => void;
  initialProviders: ProviderRow[];
}
