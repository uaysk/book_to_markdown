"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ErrorCode = exports.UploadJobStatus = exports.UserRole = void 0;
var UserRole;
(function (UserRole) {
    UserRole["USER"] = "USER";
    UserRole["ADMIN"] = "ADMIN";
})(UserRole || (exports.UserRole = UserRole = {}));
var UploadJobStatus;
(function (UploadJobStatus) {
    UploadJobStatus["PENDING"] = "PENDING";
    UploadJobStatus["PROCESSING"] = "PROCESSING";
    UploadJobStatus["PARTIAL_SUCCESS"] = "PARTIAL_SUCCESS";
    UploadJobStatus["COMPLETED"] = "COMPLETED";
    UploadJobStatus["FAILED"] = "FAILED";
})(UploadJobStatus || (exports.UploadJobStatus = UploadJobStatus = {}));
var ErrorCode;
(function (ErrorCode) {
    ErrorCode["MODEL_UNAVAILABLE"] = "MODEL_UNAVAILABLE";
    ErrorCode["UNAUTHORIZED"] = "UNAUTHORIZED";
    ErrorCode["FORBIDDEN"] = "FORBIDDEN";
    ErrorCode["INVALID_REQUEST"] = "INVALID_REQUEST";
})(ErrorCode || (exports.ErrorCode = ErrorCode = {}));
