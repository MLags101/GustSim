/** Pages follow the part of the address after '#'. When Back or Forward also changes the part before
 *  it (the runs chosen on the Compare page), browsers do not announce a changed hash, and the old
 *  page would stay on screen under the new address. */
window.addEventListener('popstate', () => window.dispatchEvent(new HashChangeEvent('hashchange')));
export {};
