import { NextFunction, Request, Response } from "express";

export const healthHandler = (_req: Request, res: Response): void => {
    res.status(200).json({ status: "ok" });
};

export const createStartupGate = (isReady: () => boolean) =>
    (_req: Request, res: Response, next: NextFunction): void => {
        if (!isReady()) {
            res.status(503).json({
                status: "unavailable",
                error: "Server is starting",
            });
            return;
        }
        next();
    };

type ReadinessLogger = {
    error: (details: { errorName: string; errorCode?: string }, message: string) => void;
};

export const createReadinessHandler = (
    checkDatabase: () => Promise<unknown>,
    logger: ReadinessLogger = console,
) =>
    async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            await checkDatabase();
            res.status(200).json({ status: "ready" });
        } catch (error) {
            logger.error({
                errorName: error instanceof Error ? error.name : "UnknownError",
                errorCode:
                    error && typeof error === "object" && "code" in error &&
                    typeof error.code === "string"
                        ? error.code
                        : undefined,
            }, "Readiness check failed");
            res.status(503).json({
                status: "unavailable",
                error: "Required dependency is unavailable",
            });
        }
    };
