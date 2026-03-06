export interface ListedModel {
  id: string;
  raw: Record<string, unknown>;
}

export interface OcrModelProvider {
  listModels(): Promise<ListedModel[]>;
  probeVision(modelId: string): Promise<boolean>;
}
