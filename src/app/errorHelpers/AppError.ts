export class AppError extends Error {
    public statusCode: number;
    constructor(statusCode: number, message: string, stack = '', cause?: unknown) {
        super(message, { cause });
        this.name = new.target.name;
        this.statusCode = statusCode;
        if (stack) {
            this.stack = stack;
        } else {
            Error.captureStackTrace(this, this.constructor)
        }
    }
}