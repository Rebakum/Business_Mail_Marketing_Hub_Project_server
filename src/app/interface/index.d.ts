import { OrgRole } from "../../../prisma/generated/prisma/enums";
import { IAuthenticatedUser } from "./authenticatedUser";

declare global {
    namespace Express {
        interface Request {
            user?: IAuthenticatedUser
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