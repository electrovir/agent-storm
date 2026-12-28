import {type ProviderModel} from '../build-api.js';

const selectedModelByList = new WeakMap<
    ReadonlyArray<Readonly<ProviderModel>>,
    Readonly<{
        modelId: string;
        model: Readonly<ProviderModel> | undefined;
    }>
>();

/** Claude Code has listed the same model both with and without this context window suffix. */
export function removeContextWindowSuffix(modelId: string) {
    return modelId.replace(/\[1m\]$/, '');
}

export function findListedModel(models: ReadonlyArray<Readonly<ProviderModel>>, modelId: string) {
    if (!models.length) {
        return undefined;
    }
    const cached = selectedModelByList.get(models);
    if (cached && cached.modelId === modelId) {
        return cached.model;
    }
    const baseModelId = removeContextWindowSuffix(modelId);
    const model = modelId
        ? models.find(({id}) => id === modelId) ||
          models.find(({id, resolvedId}) => {
              return [
                  id,
                  resolvedId || '',
              ].some((listedId) => removeContextWindowSuffix(listedId) === baseModelId);
          })
        : models.find(({isDefault}) => isDefault);
    selectedModelByList.set(models, {
        modelId,
        model,
    });
    return model;
}

/** Re-picking the selected model keeps the thread's own id for it, such as a pinned version. */
export function readPickedModelId({
    model,
    selectedModel,
    currentModelId,
}: Readonly<{
    model: Readonly<ProviderModel>;
    selectedModel: Readonly<ProviderModel> | undefined;
    currentModelId: string;
}>) {
    return model === selectedModel && currentModelId ? currentModelId : model.id;
}
