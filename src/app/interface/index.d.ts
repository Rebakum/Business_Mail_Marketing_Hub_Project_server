import { OrgRole } from "../../../prisma/generated/prisma/enums";
import { IAuthenticatedUser } from "./authenticatedUser";

declare global {
    namespace Express {
        interface Request {
            user?: IAuthenticatedUser
            requestId?: string;
            mailHubBaseUrl?: string;
        }
    }
}


declare global {
    namespace Express {
        interface Request {
            orgRole?: OrgRole;
        }
    }
}