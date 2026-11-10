type StartupLogger = {
    error: (details: { errorName: string; errorCode?: string }, message: string) => void;
};

export async function initializeServer(
    initialize: () => Promise<void>,
    listen: () => void | Promise<void>,
    logger: StartupLogger = console,
): Promise<void> {
    try {
        await initialize();
        await listen();
    } catch (error) {
        logger.error(
            {
                errorName: error instanceof Error ? error.name : "UnknownError",
                errorCode:
                    error && typeof error === "object" && "code" in error &&
                    typeof error.code === "string"
                        ? error.code
                        : undefined,
            },
            "Server initialization failed",
        );
        throw new Error("Server initialization failed");
    }
}
