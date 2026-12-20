// A number for every device this page has used. The page sends them with each capture (types/protocol.ts,
// DevicesMessage), and the server keeps each mic's noise level by them: the mics after one that is taken out move up
// a place, and a level kept by place would go to the wrong device.
export function createDeviceNumbers() {
    const numbers = new Map();
    let next = 0;
    return {
        number(id, defaultId) {
            // System default counts as the device behind it, so choosing that device by name is no new one.
            const key = id || defaultId;
            // Until the mic is allowed once the browser names no device, and System default has a number without one. The
            // device it names behind System default after the first Start is that one: its number goes on, and with it the
            // noise level the server has learned. (The key without a name is given up then: another device behind System
            // default later is another device.)
            if (!id && defaultId && numbers.has('')) {
                if (!numbers.has(defaultId))
                    numbers.set(defaultId, numbers.get(''));
                numbers.delete('');
            }
            if (!numbers.has(key))
                numbers.set(key, next++);
            return numbers.get(key);
        },
    };
}
