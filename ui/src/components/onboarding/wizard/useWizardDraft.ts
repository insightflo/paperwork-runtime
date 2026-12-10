import { useCallback, useEffect, useState } from "react";
import { isWizardLocalAdapter, type WizardAdapterType, type WizardStep } from "./adapterPresets";
import { DEFAULT_TASK_DESCRIPTION, DEFAULT_TASK_TITLE } from "./starterTemplates";

export const WIZARD_DRAFT_STORAGE_KEY = "paperwork.onboarding.wizardDraft.v1";
export const WIZARD_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export interface WizardDraft {
  companyId: string | null;
  companyPrefix: string | null;
  companyName: string;
  agentName: string;
  adapterType: WizardAdapterType;
  model: string;
  taskTitle: string;
  taskDescription: string;
  step: WizardStep;
  savedAt: number;
}

export type WizardDraftSnapshot = Omit<WizardDraft, "savedAt">;

function getBrowserStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function isValidWizardStep(value: unknown): value is WizardStep {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

export function isMeaningfulWizardDraft(draft: WizardDraftSnapshot): boolean {
  return (
    Boolean(draft.companyId) ||
    draft.companyName.trim().length > 0 ||
    draft.step > 1 ||
    (draft.agentName.trim().length > 0 && draft.agentName.trim() !== "CEO") ||
    draft.adapterType !== "claude_local" ||
    draft.model.trim().length > 0 ||
    (draft.taskTitle.trim().length > 0 && draft.taskTitle.trim() !== DEFAULT_TASK_TITLE) ||
    (draft.taskDescription.trim().length > 0 && draft.taskDescription.trim() !== DEFAULT_TASK_DESCRIPTION)
  );
}

export function clearWizardDraft(storage?: Storage | null): void {
  const target = storage === undefined ? getBrowserStorage() : storage;
  if (!target) return;
  try {
    target.removeItem(WIZARD_DRAFT_STORAGE_KEY);
  } catch {
    // Ignore storage access errors.
  }
}

export function loadWizardDraft(now = Date.now(), storage?: Storage | null): WizardDraft | null {
  const target = storage === undefined ? getBrowserStorage() : storage;
  if (!target) return null;
  try {
    const raw = target.getItem(WIZARD_DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WizardDraft> | null;
    const savedAt = parsed?.savedAt;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof savedAt !== "number" ||
      !Number.isFinite(savedAt) ||
      now - savedAt > WIZARD_DRAFT_TTL_MS ||
      !isValidWizardStep(parsed.step) ||
      typeof parsed.adapterType !== "string" ||
      !isWizardLocalAdapter(parsed.adapterType)
    ) {
      clearWizardDraft(target);
      return null;
    }
    const normalized: WizardDraft = {
      companyId: typeof parsed.companyId === "string" ? parsed.companyId : null,
      companyPrefix: typeof parsed.companyPrefix === "string" ? parsed.companyPrefix : null,
      companyName: typeof parsed.companyName === "string" ? parsed.companyName : "",
      agentName: typeof parsed.agentName === "string" ? parsed.agentName : "CEO",
      adapterType: parsed.adapterType,
      model: typeof parsed.model === "string" ? parsed.model : "",
      taskTitle: typeof parsed.taskTitle === "string" ? parsed.taskTitle : DEFAULT_TASK_TITLE,
      taskDescription:
        typeof parsed.taskDescription === "string" ? parsed.taskDescription : DEFAULT_TASK_DESCRIPTION,
      step: parsed.step,
      savedAt,
    };
    return isMeaningfulWizardDraft(normalized) ? normalized : null;
  } catch {
    clearWizardDraft(target);
    return null;
  }
}

export function saveWizardDraft(
  draft: WizardDraftSnapshot,
  now = Date.now(),
  storage?: Storage | null,
): void {
  const target = storage === undefined ? getBrowserStorage() : storage;
  if (!target || !isMeaningfulWizardDraft(draft)) return;
  try {
    target.setItem(WIZARD_DRAFT_STORAGE_KEY, JSON.stringify({ ...draft, savedAt: now } satisfies WizardDraft));
  } catch {
    // Ignore storage quota/security errors.
  }
}

export function useWizardDraft(params: {
  open: boolean;
  existingCompanyId?: string;
  snapshot: WizardDraftSnapshot;
}) {
  const { open, existingCompanyId, snapshot } = params;
  const [resumableDraft, setResumableDraft] = useState<WizardDraft | null>(null);
  const [checkedOpen, setCheckedOpen] = useState(false);

  useEffect(() => {
    if (!open) {
      setResumableDraft(null);
      setCheckedOpen(false);
      return;
    }
    const loaded = loadWizardDraft();
    const compatible =
      loaded && (!existingCompanyId || !loaded.companyId || loaded.companyId === existingCompanyId)
        ? loaded
        : null;
    setResumableDraft(compatible);
    setCheckedOpen(true);
  }, [open, existingCompanyId]);

  useEffect(() => {
    if (!open || !checkedOpen || resumableDraft) return;
    saveWizardDraft(snapshot);
  }, [open, checkedOpen, resumableDraft, snapshot]);

  const dismissResumableDraft = useCallback(() => setResumableDraft(null), []);
  const clearDraft = useCallback(() => {
    clearWizardDraft();
    setResumableDraft(null);
  }, []);

  return { resumableDraft, dismissResumableDraft, clearDraft };
}
