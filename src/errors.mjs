export class ApiError extends Error {
  constructor(status, message, code = "upstream_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export function errorBody(error) {
  return { error: { message: error.message, type: error.status >= 500 ? "api_error" : "invalid_request_error", param: null, code: error.code } };
}
