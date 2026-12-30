/**
 * Sends a camera photo to the server, where it makes an item.
 *
 * The site and the server are released together, but minutes apart. A server that doesn't know the photo's captureId
 * yet makes another item every time it gets the photo, so a photo whose answer got lost must not simply go out again.
 * /rapidfire/capture tells the two apart: only a server that knows the captureId has it, and anything may be repeated
 * there. On an older one it is a 404 that saves nothing, and the photo goes the old way, once.
 */
type Post = (path: string, form: FormData) => Promise<{ data: any }>;

/** `onlyOnce` on a rejection: the photo may be saved, and sending it again could save it a second time. */
export async function makeCapturedItem(post: Post, postWithRetry: Post, form: FormData) {
  try {
    return (await postWithRetry('/upload/rapidfire/capture', form)).data;
  } catch (err: any) {
    if (err?.response?.status !== 404) throw err;
  }
  try {
    return (await post('/upload/rapidfire', form)).data;
  } catch (err: any) {
    const status: number | undefined = err?.response?.status;
    if (status === undefined || status >= 500) err.onlyOnce = true;
    throw err;
  }
}
