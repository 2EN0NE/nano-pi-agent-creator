/**
 * Pi's virtual catalog API id. The Pi package exports only
 * VIRTUAL_MODEL_STATE_ENTRY today, so this is the one owned mirror of the
 * host constant — drop in favor of the export when Pi publishes it.
 */
export const VIRTUAL_MODEL_API = "pi-virtual";

/** Provider/id under which Bifrost registers its opt-in virtual model. */
// [pi-model-router patch-10] 虚拟模型 provider 是用户可见的（/model 里显示 <provider>/auto），
// 按 ADR-0170 D2 一次性改成 router；内部符号名仍保留 BIFROST_* 前缀。
export const BIFROST_AUTO_PROVIDER = "router";
export const BIFROST_AUTO_ID = "auto";

export function isVirtualModel(model: { api?: string } | undefined): boolean {
  return model?.api === VIRTUAL_MODEL_API;
}

export function isGenerativeModel(model: { api?: string; type?: string } | undefined): boolean {
  return !!model && !isVirtualModel(model) && model.type !== "classifier";
}

export function isBifrostAuto(model: { api?: string; provider: string; id: string } | undefined): boolean {
  return (
    model?.provider === BIFROST_AUTO_PROVIDER &&
    model.id === BIFROST_AUTO_ID &&
    isVirtualModel(model)
  );
}
