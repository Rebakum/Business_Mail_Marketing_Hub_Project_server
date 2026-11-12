export interface AuthRateLimitRule {
    window: number;
    max: number;
}

export interface AuthRateLimitConfig {
    login: AuthRateLimitRule;
    registration: AuthRateLimitRule;
    passwordReset: AuthRateLimitRule;
    verificationEmail: AuthRateLimitRule;
}

export function getAuthRateLimitConfig(nodeEnvironment: string): AuthRateLimitConfig {
    const development = nodeEnvironment === "development";
    return {
        login: { window: 15 * 60, max: development ? 10 : 5 },
        registration: {
            window: development ? 15 * 60 : 60 * 60,
            max: development ? 10 : 3,
        },
        passwordReset: {
            window: development ? 15 * 60 : 60 * 60,
            max: development ? 10 : 3,
        },
        verificationEmail: {
            window: development ? 15 * 60 : 60 * 60,
            max: development ? 10 : 3,
        },
    };
}
