import { randomBytes } from 'node:crypto';
import process from 'node:process';

export function linuxOnlySkipReason(feature, platform = process.platform) {
    return platform === 'linux' ? false : `${feature} requires Linux (current platform: ${platform})`;
}

// Linux abstract sockets never have a filesystem pathname to unlink on close.
// The @ form is for Go's Unix dialer and for passing through argv; Node needs
// the equivalent leading NUL. The random name also avoids concurrent binds.
export function abstractSocketFixture() {
    if (process.platform !== 'linux') throw new Error('Linux abstract Unix sockets are required for this test');
    const name = `@mindcraft-test-${randomBytes(20).toString('hex')}`;
    return { name, address: `\0${name.slice(1)}` };
}
