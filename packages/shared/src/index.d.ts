export declare enum UserRole {
    USER = "USER",
    ADMIN = "ADMIN"
}
export declare enum UploadJobStatus {
    PENDING = "PENDING",
    PROCESSING = "PROCESSING",
    PARTIAL_SUCCESS = "PARTIAL_SUCCESS",
    COMPLETED = "COMPLETED",
    FAILED = "FAILED"
}
export declare enum ErrorCode {
    MODEL_UNAVAILABLE = "MODEL_UNAVAILABLE",
    UNAUTHORIZED = "UNAUTHORIZED",
    FORBIDDEN = "FORBIDDEN",
    INVALID_REQUEST = "INVALID_REQUEST"
}
export interface SystemSettingsResponse {
    ocrDefaultModel: string | null;
    llmDefaultModel: string | null;
    embeddingModel: string;
    modelRequestConcurrency: number;
}
export interface VlmModel {
    id: string;
    source: 'hint' | 'probe' | 'cache';
    checkedAt: string;
}
