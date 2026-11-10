import { NextFunction, Request, Response } from 'express';
import status from "http-status";
import { ZodError } from "zod";
import { AppError } from "./AppError";
import { envVars } from "../config/env";

export const globalErrorHandler = (err: any, req: Request, res: Response, next: NextFunction) => {
    let statusCode: number = status.INTERNAL_SERVER_ERROR;
    let message: string = "Internal Server Error";
    let errorSources: { path: string | number; message: string }[] = [];

    if (err instanceof ZodError) {
        statusCode = status.BAD_REQUEST;
        message = err.issues.map(e => `${e.path.join(".")}: ${e.message}`).join(", ") || "Validation Error";
        errorSources = err.issues.map(e => ({
            path: e.path[e.path.length - 1] as string | number || "",
            message: e.message
        }));
    } else if (err instanceof AppError) {
        statusCode = err.statusCode;
        message = err.message;
        errorSources = [{ path: "", message: err.message }];
    } else if (err instanceof Error) {
        statusCode = status.INTERNAL_SERVER_ERROR;
        message = err.message;
        errorSources = [{ path: "", message: err.message }];
    }

    let code = "INTERNAL_SERVER_ERROR";
    if (err instanceof ZodError || statusCode === status.BAD_REQUEST) {
        code = "VALIDATION_ERROR";
    } else if (statusCode === status.UNAUTHORIZED) {
        code = "UNAUTHORIZED";
    } else if (statusCode === status.FORBIDDEN) {
        code = "FORBIDDEN";
    } else if (statusCode === status.NOT_FOUND) {
        code = "NOT_FOUND";
    } else if (statusCode === status.CONFLICT) {
        code = "CONFLICT";
    }

    res.status(statusCode).json({
        success: false,
        error: {
            code,
            message,
        },
        ...(envVars.NODE_ENV === "development" ? { errorSources, stack: err?.stack } : {}),
    });
};
