// Storage that cannot take the app down.
//
// `localStorage` and `sessionStorage` are not always there to be read. Safari
// in private browsing, a browser set to block site data, a locked-down webview:
// in those the property accessor itself raises a SecurityError, before any key
// is named. An unguarded read at module scope or in a render body therefore
// does not return null — it throws, and if it throws inside a provider that
// wraps the router, what the person gets is a white screen.
//
// That is what used to happen here: the auth provider decided its initial
// loading state by reading a token straight out of localStorage, so a browser
// that refused the read lost the entire app rather than one signed-out session.
//
// Writes fail differently and just as quietly — a full quota, or a private
// window that allows the read and refuses the write. Neither is worth an error
// path of its own, because there is nothing useful to do about them: what is
// stored here is a convenience, and the app has to work without it.

function area(kind) {
  try {
    // Touching the property is itself what throws, so this is the check.
    return window[kind];
  } catch {
    return null;
  }
}

function read(kind, key) {
  try {
    return area(kind)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(kind, key, value) {
  try {
    area(kind)?.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function drop(kind, key) {
  try {
    area(kind)?.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export const local = {
  get: (key) => read('localStorage', key),
  set: (key, value) => write('localStorage', key, value),
  remove: (key) => drop('localStorage', key),
};

export const session = {
  get: (key) => read('sessionStorage', key),
  set: (key, value) => write('sessionStorage', key, value),
  remove: (key) => drop('sessionStorage', key),
};

/** Parses a stored JSON string, treating absent and malformed alike as null. */
export function parseJson(raw) {
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
