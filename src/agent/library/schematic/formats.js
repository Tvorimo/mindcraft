const hasOwn = (value, key) => value !== null && typeof value === 'object'
    && Object.hasOwn(value, key);

function ownData(value, key) {
    if (value === null || typeof value !== 'object') return { present: false };
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value')
        ? { present: true, value: descriptor.value }
        : { present: false };
}

function tagValue(compound, key, type) {
    const field = ownData(compound, key);
    if (!field.present || !field.value || typeof field.value !== 'object'
        || ownData(field.value, 'type').value !== type) return { present: false };
    const value = ownData(field.value, 'value');
    return value.present ? value : { present: false };
}

function requireCompound(parsed, label) {
    if (!parsed || typeof parsed !== 'object' || ownData(parsed, 'type').value !== 'compound') {
        throw new TypeError(`${label} NBT root must be a compound`);
    }
    const root = ownData(parsed, 'value');
    if (!root.present || !root.value || typeof root.value !== 'object' || Array.isArray(root.value)) {
        throw new TypeError(`${label} NBT compound is missing`);
    }
    return root.value;
}

function copyDenseArray(value) {
    if (!Array.isArray(value)) return null;
    const copy = new Array(value.length);
    for (let index = 0; index < value.length; index++) {
        const item = ownData(value, index);
        if (!item.present) return null;
        copy[index] = item.value;
    }
    return copy;
}

function dimension(value, label, format) {
    if (!Number.isInteger(value) || value <= 0 || value > 32767) {
        throw new Error(`Invalid ${format} schematic: ${label} must be a positive short dimension`);
    }
    return value;
}

function readOptionalDataVersion(root, format) {
    const field = ownData(root, 'DataVersion');
    if (!field.present) return null;
    const value = tagValue(root, 'DataVersion', 'int');
    if (!value.present || !Number.isSafeInteger(value.value) || value.value <= 0 || value.value > 0x7fffffff) {
        throw new Error(`Invalid ${format} schematic: DataVersion must be a positive int`);
    }
    return value.value;
}

function integerVectorTag(compound, key, format) {
    const field = ownData(compound, key);
    if (!field.present) return { present: false, value: [0, 0, 0] };
    const tag = tagValue(compound, key, 'intArray');
    const values = tag.present ? copyDenseArray(tag.value) : null;
    if (!values || values.length !== 3 || values.some((value) => !Number.isInteger(value)
        || value < -0x80000000 || value > 0x7fffffff)) {
        throw new Error(`Invalid ${format} schematic: ${key} must be an intArray of three signed integers`);
    }
    return { present: true, value: values };
}

/** Validate the selected Sponge v2 structure; compiler-only fields are opt-in. */
export function validateSpongeStructure(parsed, { compilerShape = false } = {}) {
    if (typeof compilerShape !== 'boolean') throw new TypeError('compilerShape must be a boolean');
    const root = requireCompound(parsed, 'Sponge v2');
    const fail = (message) => { throw new Error(`Invalid Sponge v2 schematic: ${message}`); };
    const version = tagValue(root, 'Version', 'int');
    const dataVersion = tagValue(root, 'DataVersion', 'int');
    if (!version.present || version.value !== 2 || !dataVersion.present
        || !Number.isSafeInteger(dataVersion.value) || dataVersion.value <= 0 || dataVersion.value > 0x7fffffff) {
        fail('Version 2 and a positive DataVersion int are required');
    }

    const dims = ['Width', 'Height', 'Length'].map((key) => {
        const value = tagValue(root, key, 'short');
        if (!value.present) fail(`${key} must be a short dimension`);
        return dimension(value.value, key, 'Sponge v2');
    });
    const volume = dims.reduce((product, size) => product * size, 1);
    if (!Number.isSafeInteger(volume)) fail('invalid volume');

    let offset;
    try { offset = integerVectorTag(root, 'Offset', 'Sponge v2'); }
    catch (error) { fail(error.message.replace(/^Invalid Sponge v2 schematic: /, '')); }

    let anchor = null;
    const metadataField = ownData(root, 'Metadata');
    if (metadataField.present) {
        const metadata = tagValue(root, 'Metadata', 'compound');
        if (!metadata.present || !metadata.value || typeof metadata.value !== 'object' || Array.isArray(metadata.value)) {
            fail('Metadata must be a compound');
        }
        const anchorField = ownData(metadata.value, 'MindcraftAnchor');
        if (anchorField.present) {
            let parsedAnchor;
            try { parsedAnchor = integerVectorTag(metadata.value, 'MindcraftAnchor', 'Sponge v2'); }
            catch (error) { fail(`Metadata.MindcraftAnchor ${error.message.replace(/^Invalid Sponge v2 schematic: MindcraftAnchor /, '')}`); }
            anchor = parsedAnchor.value;
            if (anchor.some((value, axis) => value < 0 || value >= dims[axis])) {
                fail('Metadata.MindcraftAnchor must be within the declared grid');
            }
        }
    }

    const paletteTag = ownData(root, 'Palette');
    const paletteValue = tagValue(root, 'Palette', 'compound');
    if (!paletteTag.present || !paletteValue.present || !paletteValue.value
        || typeof paletteValue.value !== 'object' || Array.isArray(paletteValue.value)) fail('Palette must be a compound');
    const palette = paletteValue.value;
    const paletteNames = Object.keys(palette);
    const paletteMax = tagValue(root, 'PaletteMax', 'int');
    if (!paletteNames.length || !paletteMax.present || paletteMax.value !== paletteNames.length) fail('invalid palette size');

    const states = new Array(paletteNames.length);
    for (const name of paletteNames) {
        const index = tagValue(palette, name, 'int');
        if (!index.present || !Number.isSafeInteger(index.value) || index.value < 0
            || index.value >= states.length || states[index.value] !== undefined) fail('invalid palette index');
        states[index.value] = name;
    }

    if (compilerShape) {
        if (!offset.present) {
            fail('invalid compiler Offset');
        }
        for (const key of ['BlockEntities', 'Entities']) {
            const list = tagValue(root, key, 'list');
            const listValue = list.present ? ownData(list.value, 'value') : { present: false };
            const listType = list.present ? ownData(list.value, 'type') : { present: false };
            const valuesInList = listValue.present && listType.value === 'compound'
                ? copyDenseArray(listValue.value) : null;
            if (!valuesInList || valuesInList.length !== 0) fail(`invalid compiler ${key}`);
        }
    }

    const blockData = tagValue(root, 'BlockData', 'byteArray');
    const bytes = blockData.present ? copyDenseArray(blockData.value) : null;
    if (!bytes || bytes.some((byte) => !Number.isInteger(byte) || byte < -128 || byte > 127)) {
        fail('BlockData must be a byteArray');
    }
    const indices = [];
    for (let cursor = 0; cursor < bytes.length;) {
        let value = 0;
        let shift = 0;
        let byte;
        let count = 0;
        do {
            if (cursor >= bytes.length || count === 5) fail('truncated or oversized BlockData VarInt');
            byte = bytes[cursor++] & 255;
            count++;
            value += (byte & 127) * (2 ** shift);
            shift += 7;
        } while (byte & 128);
        if (value > 0x7fffffff || (count > 1 && (byte & 127) === 0) || value >= states.length) {
            fail('noncanonical or out-of-range palette index');
        }
        indices.push(value);
        if (indices.length > volume) fail('too many voxels');
    }
    if (indices.length !== volume) fail('voxel count does not match dimensions');
    return Object.freeze({ format: 'sponge', version: 2, dataVersion: dataVersion.value,
        dims: Object.freeze(dims), offset: Object.freeze(offset.value), offsetPresent: offset.present,
        anchor: anchor === null ? null : Object.freeze(anchor), states: Object.freeze(states), indices: Object.freeze(indices) });
}

/** Validate the selected classic MCEdit/legacy structure without format detection. */
export function validateMcEditStructure(parsed) {
    const root = requireCompound(parsed, 'MCEdit');
    const fail = (message) => { throw new Error(`Invalid MCEdit schematic: ${message}`); };
    const dims = ['Width', 'Height', 'Length'].map((key) => {
        const value = tagValue(root, key, 'short');
        if (!value.present) fail(`${key} must be a short dimension`);
        return dimension(value.value, key, 'MCEdit');
    });
    const volume = dims.reduce((product, size) => product * size, 1);
    if (!Number.isSafeInteger(volume)) fail('invalid volume');

    const arrays = Object.create(null);
    for (const key of ['Blocks', 'Data']) {
        const value = tagValue(root, key, 'byteArray');
        const bytes = value.present ? copyDenseArray(value.value) : null;
        if (!bytes || bytes.length !== volume || bytes.some((byte) => !Number.isInteger(byte) || byte < -128 || byte > 127)) {
            fail(`${key} must be a byteArray matching the dimensions`);
        }
        arrays[key] = bytes;
    }
    const addBlocksField = ownData(root, 'AddBlocks');
    if (addBlocksField.present) {
        const value = tagValue(root, 'AddBlocks', 'byteArray');
        const bytes = value.present ? copyDenseArray(value.value) : null;
        if (!bytes || bytes.length !== Math.ceil(volume / 2)
            || bytes.some((byte) => !Number.isInteger(byte) || byte < -128 || byte > 127)) {
            fail('AddBlocks must be a packed byteArray matching the dimensions');
        }
        arrays.AddBlocks = bytes;
    }
    const offsetKeys = ['WEOffsetX', 'WEOffsetY', 'WEOffsetZ'];
    if (offsetKeys.some((key) => hasOwn(root, key))) {
        for (const key of offsetKeys) {
            const value = tagValue(root, key, 'int');
            if (!value.present || !Number.isInteger(value.value)
                || value.value < -0x80000000 || value.value > 0x7fffffff) {
                fail(`${key} must be an int when any WorldEdit offset is present`);
            }
        }
    }
    return Object.freeze({ format: 'mcedit', dims: Object.freeze(dims), volume,
        blocks: Object.freeze(arrays.Blocks), data: Object.freeze(arrays.Data),
        addBlocks: arrays.AddBlocks ? Object.freeze(arrays.AddBlocks) : null,
        dataVersion: readOptionalDataVersion(root, 'MCEdit') });
}
