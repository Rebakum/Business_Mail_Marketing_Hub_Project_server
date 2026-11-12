import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { TextDecoder } from "node:util";

export const MAX_ATTACHMENT_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENT_TOTAL_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENT_COUNT = 5;

const allowedAttachmentTypes = new Set([
    "application/pdf",
    "application/rtf",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/zip",
    "image/gif",
    "image/jpeg",
    "image/png",
    "image/webp",
    "text/csv",
    "text/plain",
]);

export function isAllowedAttachmentMimeType(contentType: string): boolean {
    return allowedAttachmentTypes.has(contentType.toLowerCase());
}

export function sanitizeAttachmentFilename(filename: string | undefined, index = 0): string {
    const sanitizedBasename = (filename ?? "")
        .normalize("NFC")
        .replace(/\\/g, "/")
        .split("/")
        .at(-1)
        ?.replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/[\uD800-\uDFFF]/g, (character, position, value: string) => {
            const code = character.charCodeAt(0);
            const paired = code >= 0xd800 && code <= 0xdbff
                ? value.charCodeAt(position + 1) >= 0xdc00 && value.charCodeAt(position + 1) <= 0xdfff
                : value.charCodeAt(position - 1) >= 0xd800 && value.charCodeAt(position - 1) <= 0xdbff;
            return paired ? character : "_";
        })
        .replace(/[<>:"|?*]/g, "_")
        .trim();
    const safeBasename = sanitizedBasename ? [...sanitizedBasename].slice(0, 180).join("") : "";

    if (!safeBasename || safeBasename === "." || safeBasename === "..") {
        return `attachment-${index + 1}`;
    }
    return safeBasename;
}

export interface OutgoingAttachment {
    filename: string;
    contentType: string;
    content: Buffer;
    contentId?: string;
    disposition?: "inline" | "attachment";
}

function hasSignature(content: Buffer, signature: number[]): boolean {
    return content.length >= signature.length &&
        signature.every((byte, index) => content[index] === byte);
}

function isZipContent(content: Buffer): boolean {
    return content.length >= 4 &&
        content[0] === 0x50 &&
        content[1] === 0x4b &&
        [[0x03, 0x04], [0x05, 0x06], [0x07, 0x08]].some(
            ([third, fourth]) => content[2] === third && content[3] === fourth,
        );
}

function containsZipEntryName(content: Buffer, entryName: string): boolean {
    return content.includes(Buffer.from(entryName, "ascii"));
}

function isSafeTextContent(content: Buffer): boolean {
    if (content.includes(0)) return false;
    if (
        content.subarray(0, 1024).includes(Buffer.from("%PDF-")) ||
        isZipContent(content) ||
        hasSignature(content, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) ||
        (content.length >= 3 && hasSignature(content, [0xff, 0xd8, 0xff])) ||
        ["GIF87a", "GIF89a"].includes(content.subarray(0, 6).toString("ascii")) ||
        (content.length >= 12 &&
            content.subarray(0, 4).toString("ascii") === "RIFF" &&
            content.subarray(8, 12).toString("ascii") === "WEBP")
    ) {
        return false;
    }
    try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
        return !/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text);
    } catch {
        return false;
    }
}

function contentMatchesMimeType(content: Buffer, contentType: string): boolean {
    switch (contentType.toLowerCase()) {
        case "application/pdf":
            return content.subarray(0, 1024).includes(Buffer.from("%PDF-"));
        case "application/rtf":
            return content.subarray(0, 16).toString("ascii").startsWith("{\\rtf");
        case "application/zip":
            return isZipContent(content);
        case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
            return isZipContent(content) &&
                containsZipEntryName(content, "[Content_Types].xml") &&
                containsZipEntryName(content, "ppt/presentation.xml");
        case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
            return isZipContent(content) &&
                containsZipEntryName(content, "[Content_Types].xml") &&
                containsZipEntryName(content, "xl/workbook.xml");
        case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
            return isZipContent(content) &&
                containsZipEntryName(content, "[Content_Types].xml") &&
                containsZipEntryName(content, "word/document.xml");
        case "image/gif":
            return ["GIF87a", "GIF89a"].some((signature) => content.subarray(0, 6).toString("ascii") === signature);
        case "image/jpeg":
            return content.length >= 3 && hasSignature(content, [0xff, 0xd8, 0xff]);
        case "image/png":
            return hasSignature(content, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        case "image/webp":
            return content.length >= 12 &&
                content.subarray(0, 4).toString("ascii") === "RIFF" &&
                content.subarray(8, 12).toString("ascii") === "WEBP";
        case "text/csv":
        case "text/plain":
            return isSafeTextContent(content);
        default:
            return false;
    }
}

export function validateOutgoingAttachments(attachments: OutgoingAttachment[]): OutgoingAttachment[] {
    if (attachments.length > MAX_ATTACHMENT_COUNT) {
        throw new AppError(status.BAD_REQUEST, "Too many email attachments.");
    }

    let totalBytes = 0;
    return attachments.map((attachment, index) => {
        if (!isAllowedAttachmentMimeType(attachment.contentType)) {
            throw new AppError(status.BAD_REQUEST, "Email attachment MIME type is not supported.");
        }
        if (attachment.content.length > MAX_ATTACHMENT_FILE_BYTES) {
            throw new AppError(413, "Email attachment exceeds the supported size.");
        }
        totalBytes += attachment.content.length;
        if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
            throw new AppError(413, "Total email attachment size exceeds the supported limit.");
        }
        if (!contentMatchesMimeType(attachment.content, attachment.contentType)) {
            throw new AppError(status.BAD_REQUEST, "Email attachment content does not match its MIME type.");
        }
        if (
            attachment.contentId !== undefined &&
            !/^[A-Za-z0-9._:+-]{1,250}(?:@[A-Za-z0-9.-]{1,253})?$/.test(attachment.contentId)
        ) {
            throw new AppError(status.BAD_REQUEST, "Email attachment content identifier is invalid.");
        }

        return {
            filename: sanitizeAttachmentFilename(attachment.filename, index),
            contentType: attachment.contentType.toLowerCase(),
            content: attachment.content,
            ...(attachment.contentId ? { contentId: attachment.contentId } : {}),
            ...(attachment.disposition ? { disposition: attachment.disposition } : {}),
        };
    });
}

export function decodeOutgoingAttachments(
    attachments: Array<{ filename: string; contentType: string; contentBase64: string }> = [],
): OutgoingAttachment[] {
    return validateOutgoingAttachments(attachments.map((attachment) => {
        if (
            !attachment.contentBase64 ||
            attachment.contentBase64.length % 4 !== 0 ||
            attachment.contentBase64.length > Math.ceil(MAX_ATTACHMENT_FILE_BYTES / 3) * 4
        ) {
            throw new AppError(status.BAD_REQUEST, "Email attachment content is invalid.");
        }

        const content = Buffer.from(attachment.contentBase64, "base64");
        if (content.toString("base64") !== attachment.contentBase64) {
            throw new AppError(status.BAD_REQUEST, "Email attachment content is invalid.");
        }

        return {
            filename: attachment.filename,
            contentType: attachment.contentType,
            content,
        };
    }));
}
