/**
 * Uploads are same-origin. A relative Location keeps the browser on the
 * public HTTPS origin instead of leaking the reverse proxy's internal HTTP
 * scheme into tus's follow-up HEAD/PATCH requests.
 */
export const audioUploadLocationOptions = { relativeLocation: true };
