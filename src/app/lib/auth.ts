import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { prisma } from "./prisma";
// import { bearer, emailOTP } from "better-auth/plugins";
import { envVars } from "../config/env";
import { createAllowedOrigins } from "./corsPolicy";
import { getAuthRateLimitConfig } from "./authRateLimitConfig";
import { createAuthVerificationEmailSender } from "./authVerificationEmail";
// import { UserRole } from "../../../prisma/generated/prisma/enums";
// import { sendEmail } from "../utils/email";

const authRateLimits = getAuthRateLimitConfig(envVars.NODE_ENV);

export const auth = betterAuth({


    baseUrl: envVars.BETTER_AUTH_URL,
    secret: envVars.BETTER_AUTH_SECRET,

    // Allow the frontend origin (and localhost for dev) to interact with better-auth
    trustedOrigins: createAllowedOrigins({
        nodeEnv: envVars.NODE_ENV,
        frontendUrl: envVars.FRONTEND_URL,
        configuredOrigins: envVars.CORS_ALLOWED_ORIGINS,
    }),

    //postgresql connected database
    database: prismaAdapter(prisma, {
        provider: "postgresql",
    }),


    advanced: {
        ipAddress: {
            ipAddressHeaders: ["x-forwarded-for"],
        },
    },


    //additional fields for User Model in Better Auth
    // user: {
    //     additionalFields: {
    //         role: {
    //             type: "string",
    //             defaultValue: "CUSTOMER",
    //             required: false,
    //         },
    //         isDeleted: {
    //             type: "boolean",
    //             required: true,
    //             defaultValue: false,
    //         },
    //         status: {
    //             type: "string",
    //             defaultValue: "ACTIVE",
    //             required: false,
    //         },
    //         timezone: {
    //             type: "string",
    //             required: false,
    //         },
    //         country: {
    //             type: "string",
    //             required: false,
    //         }
    //     }
    // },

    //its a email and password based authentication for user
    emailAndPassword: {
        enabled: true,
        requireEmailVerification: true,
    },

    rateLimit: {
        enabled: true,
        window: 10,
        max: 100,
        storage: "memory",
        customRules: {
            "/sign-in/email": {
                ...authRateLimits.login,
            },
            "/sign-up/email": {
                ...authRateLimits.registration,
            },
            "/request-password-reset": {
                ...authRateLimits.passwordReset,
            },
            "/send-verification-email": {
                ...authRateLimits.verificationEmail,
            },
            "/reset-password": { window: 15 * 60, max: 5 },
            "/reset-password/*": { window: 60 * 60, max: 10 },
            "/verify-email": { window: 60 * 60, max: 10 },
            "/change-password": { window: 15 * 60, max: 5 },
            "/change-email": { window: 60 * 60, max: 3 },
        },
    },

    emailVerification: {
        sendOnSignUp: false,
        sendOnSignIn: false,
        autoSignInAfterVerification: false,
        sendVerificationEmail: createAuthVerificationEmailSender({
            host: envVars.AUTH_SMTP_HOST,
            port: envVars.AUTH_SMTP_PORT,
            secure: envVars.AUTH_SMTP_SECURE,
            username: envVars.AUTH_SMTP_USERNAME,
            password: envVars.AUTH_SMTP_PASSWORD,
            from: envVars.AUTH_EMAIL_FROM,
        }),
    },

    // databaseHooks: {
    //     user: {
    //         create: {
    //             before: async (user) => {
    //                 const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

    //                 //time zones
    //                 const countryTimezones: any = {
    //                     AF: "Asia/Kabul", AL: "Europe/Tirane", DZ: "Africa/Algiers", AS: "Pacific/Pago_Pago", AD: "Europe/Andorra", AO: "Africa/Luanda", AR: "America/Argentina/Buenos_Aires", AM: "Asia/Yerevan", AU: "Australia/Sydney", AT: "Europe/Vienna", AZ: "Asia/Baku", BH: "Asia/Bahrain", BD: "Asia/Dhaka", BY: "Europe/Minsk", BE: "Europe/Brussels", BZ: "America/Belize", BJ: "Africa/Porto-Novo", BM: "Atlantic/Bermuda", BT: "Asia/Thimphu", BO: "America/La_Paz", BA: "Europe/Sarajevo", BW: "Africa/Gaborone", BR: "America/Sao_Paulo", BN: "Asia/Brunei", BG: "Europe/Sofia", BF: "Africa/Ouagadougou", BI: "Africa/Bujumbura", KH: "Asia/Phnom_Penh", CM: "Africa/Douala", CA: "America/Toronto", CV: "Atlantic/Cape_Verde", CF: "Africa/Bangui", TD: "Africa/Ndjamena", CL: "America/Santiago", CN: "Asia/Shanghai", CO: "America/Bogota", KM: "Indian/Comoro", CD: "Africa/Kinshasa", CG: "Africa/Brazzaville", CR: "America/Costa_Rica", CI: "Africa/Abidjan", HR: "Europe/Zagreb", CU: "America/Havana", CY: "Asia/Nicosia", CZ: "Europe/Prague", DK: "Europe/Copenhagen", DJ: "Africa/Djibouti", DM: "America/Dominica", DO: "America/Santo_Domingo", EC: "America/Guayaquil", EG: "Africa/Cairo", SV: "America/El_Salvador", GQ: "Africa/Malabo", ER: "Africa/Asmara", EE: "Europe/Tallinn", ET: "Africa/Addis_Ababa", FJ: "Pacific/Fiji", FI: "Europe/Helsinki", FR: "Europe/Paris", GA: "Africa/Libreville", GM: "Africa/Banjul", GE: "Asia/Tbilisi", DE: "Europe/Berlin", GH: "Africa/Accra", GR: "Europe/Athens", GL: "America/Godthab", GD: "America/Grenada", GT: "America/Guatemala", GN: "Africa/Conakry", GW: "Africa/Bissau", GY: "America/Guyana", HT: "America/Port-au-Prince", HN: "America/Tegucigalpa", HK: "Asia/Hong_Kong", HU: "Europe/Budapest", IS: "Atlantic/Reykjavik", IN: "Asia/Kolkata", ID: "Asia/Jakarta", IR: "Asia/Tehran", IQ: "Asia/Baghdad", IE: "Europe/Dublin", IL: "Asia/Jerusalem", IT: "Europe/Rome", JM: "America/Jamaica", JP: "Asia/Tokyo", JO: "Asia/Amman", KZ: "Asia/Almaty", KE: "Africa/Nairobi", KI: "Pacific/Tarawa", KW: "Asia/Kuwait", KG: "Asia/Bishkek", LA: "Asia/Vientiane", LV: "Europe/Riga", LB: "Asia/Beirut", LS: "Africa/Maseru", LR: "Africa/Monrovia", LY: "Africa/Tripoli", LT: "Europe/Vilnius", LU: "Europe/Luxembourg", MO: "Asia/Macau", MK: "Europe/Skopje", MG: "Indian/Antananarivo", MW: "Africa/Blantyre", MY: "Asia/Kuala_Lumpur", MV: "Indian/Maldives", ML: "Africa/Bamako", MT: "Europe/Malta", MH: "Pacific/Majuro", MR: "Africa/Nouakchott", MU: "Indian/Mauritius", MX: "America/Mexico_City", FM: "Pacific/Chuuk", MD: "Europe/Chisinau", MC: "Europe/Monaco", MN: "Asia/Ulaanbaatar", ME: "Europe/Podgorica", MA: "Africa/Casablanca", MZ: "Africa/Maputo", MM: "Asia/Yangon", NA: "Africa/Windhoek", NR: "Pacific/Nauru", NP: "Asia/Kathmandu", NL: "Europe/Amsterdam", NZ: "Pacific/Auckland", NI: "America/Managua", NE: "Africa/Niamey", NG: "Africa/Lagos", KP: "Asia/Pyongyang", NO: "Europe/Oslo", OM: "Asia/Muscat", PK: "Asia/Karachi", PW: "Pacific/Palau", PA: "America/Panama", PG: "Pacific/Port_Moresby", PY: "America/Asuncion", PE: "America/Lima", PH: "Asia/Manila", PL: "Europe/Warsaw", PT: "Europe/Lisbon", QA: "Asia/Qatar", RO: "Europe/Bucharest", RU: "Europe/Moscow", RW: "Africa/Kigali", KN: "America/St_Kitts", LC: "America/St_Lucia", VC: "America/St_Vincent", WS: "Pacific/Apia", SM: "Europe/San_Marino", ST: "Africa/Sao_Tome", SA: "Asia/Riyadh", SN: "Africa/Dakar", RS: "Europe/Belgrade", SC: "Indian/Mahe", SL: "Africa/Freetown", SG: "Asia/Singapore", SK: "Europe/Bratislava", SI: "Europe/Ljubljana", SB: "Pacific/Guadalcanal", SO: "Africa/Mogadishu", ZA: "Africa/Johannesburg", KR: "Asia/Seoul", ES: "Europe/Madrid", LK: "Asia/Colombo", SD: "Africa/Khartoum", SR: "America/Paramaribo", SZ: "Africa/Mbabane", SE: "Europe/Stockholm", CH: "Europe/Zurich", SY: "Asia/Damascus", TW: "Asia/Taipei", TJ: "Asia/Dushanbe", TZ: "Africa/Dar_es_Salaam", TH: "Asia/Bangkok", TL: "Asia/Dili", TG: "Africa/Lome", TO: "Pacific/Tongatapu", TT: "America/Port_of_Spain", TN: "Africa/Tunis", TR: "Europe/Istanbul", TM: "Asia/Ashgabat", UG: "Africa/Kampala", UA: "Europe/Kiev", AE: "Asia/Dubai", GB: "Europe/London", US: "America/New_York", UY: "America/Montevideo", UZ: "Asia/Tashkent", VU: "Pacific/Efate", VE: "America/Caracas", VN: "Asia/Ho_Chi_Minh", YE: "Asia/Aden", ZM: "Africa/Lusaka", ZW: "Africa/Harare",
    //                 };

    //                 let presentCountry = Object.keys(countryTimezones).find(
    //                     (key) => countryTimezones[key] === localTimezone
    //                 );

    //                 if (!presentCountry) {
    //                     presentCountry = Object.keys(countryTimezones).find((key) =>
    //                         countryTimezones[key].includes(localTimezone.split("/")[1])
    //                     );
    //                 }

    //                 return {
    //                     data: {
    //                         ...user,
    //                         timezone: localTimezone,
    //                         country: presentCountry || null
    //                     }
    //                 };
    //             }
    //         }
    //     },
    //     session: {
    //         create: {
    //             after: async (session) => {
    //                 await prisma.user.update({
    //                     where: { id: session.userId },
    //                     data: { lastLogin: new Date() }
    //                 });
    //             }
    //         }
    //     }
    // },

    //bearer auth for API authentication
    // plugins: [
    //     bearer(),


    //     //email OTP
    //     emailOTP({
    //         overrideDefaultEmailVerification: true,
    //         sendVerificationOnSignUp: true,

    //         async sendVerificationOTP({
    //             email, otp, type
    //         }) {
    //             console.log(`[OTP] ✅ sendVerificationOTP CALLED — email=${email}, type=${type}, time=${new Date().toISOString()}`);


    //             //Email verification. 
    //             if (type === "email-verification") {
    //                 console.log(`[OTP] Handling email-verification for ${email}`);

    //                 let user = await prisma.user.findUnique({ where: { email } });
    //                 console.log(`[OTP] DB lookup result — found=${!!user}, verified=${user?.emailVerified}, role=${user?.role}`);

    //                 if (!user) {
    //                     console.warn(`[OTP] User not found on first attempt. Retrying in 500ms...`);
    //                     await new Promise(resolve => setTimeout(resolve, 500));
    //                     user = await prisma.user.findUnique({ where: { email } });
    //                     console.log(`[OTP] Retry DB lookup — found=${!!user}`);
    //                 }

    //                 if (!user) {
    //                     console.error(`[OTP] ❌ User ${email} still not found after retry. Aborting.`);
    //                     return;
    //                 }

    //                 if (user.role === UserRole.ADMIN) {
    //                     console.log(`[OTP] ⏭ Skipping — user is ADMIN`);
    //                     return;
    //                 }

    //                 // removed !user.emailVerified guard — was silently blocking resends
    //                 console.log(`[OTP] Attempting to send verification email to ${email}...`);
    //                 sendEmail({
    //                     to: email,
    //                     subject: "Your OTP for email verification",
    //                     templateName: "otp",
    //                     templateData: {
    //                         name: user.name,
    //                         otp: otp,
    //                     }
    //                 })
    //                     .then(() => console.log(`[OTP] ✅ Verification email sent to ${email}`))
    //                     .catch((error: any) => console.error(`[OTP] ❌ Failed to send verification email to ${email}`, {
    //                         message: error?.message ?? error,
    //                         stack: error?.stack ?? null,
    //                         code: error?.code ?? null,
    //                         response: error?.response ?? null,
    //                     }));

    //                 console.log(`[OTP] sendEmail fired (non-blocking) for ${email}`);
    //             } else if (type === "forget-password") {
    //                 console.log(`[OTP] Handling forget-password for ${email}`);
    //                 let user = await prisma.user.findUnique({ where: { email } });

    //                 if (!user) {
    //                     console.error(`[OTP] ❌ User ${email} not found for forget password.`);
    //                     return;
    //                 }

    //                 console.log(`[OTP] Attempting to send forget-password email to ${email}...`);
    //                 try {
    //                     await sendEmail({
    //                         to: email,
    //                         subject: "Your OTP for password reset",
    //                         templateName: "otp",
    //                         templateData: {
    //                             name: user.name,
    //                             otp: otp,
    //                         }
    //                     });
    //                     console.log(`[OTP] ✅ Forget password email sent to ${email}`);
    //                 } catch (error: any) {
    //                     console.error(`[OTP] ❌ Failed to send forget password email to ${email}`);
    //                     throw error;
    //                 }
    //             }


    //         },
    //         expiresIn: 2 * 60,
    //         otpLength: 6,
    //     })



    // ],

    //session
    // session: {
    //     expiresIn: 60 * 60 * 24,       // fixed: was 60*60*60*24
    //     updateAge: 60 * 60 * 24,
    //     cookieCache: {
    //         enabled: true,
    //         maxAge: 60 * 60 * 24,
    //     },
    //     //ensures revokes apply immediately
    //     disableCookieCache: true,
    // },

});