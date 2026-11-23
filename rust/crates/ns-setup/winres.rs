// Windows resources written without a resource compiler (shared by the
// build scripts of ns-setup and ns-app): the app icon, and optionally an
// application manifest, as a `.res` file the MSVC linker takes as input.

use std::path::Path;

const RT_ICON: u16 = 3;
const RT_GROUP_ICON: u16 = 14;
const RT_MANIFEST: u16 = 24;

/// One resource: a 32-byte header (numeric type and name), the data, and
/// padding to a 4-byte boundary.
fn res_entry(out: &mut Vec<u8>, kind: u16, name: u16, flags: u16, data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out.extend_from_slice(&32u32.to_le_bytes());
    for v in [0xFFFF, kind, 0xFFFF, name] {
        out.extend_from_slice(&u16::to_le_bytes(v));
    }
    out.extend_from_slice(&0u32.to_le_bytes()); // data version
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&0x0409u16.to_le_bytes()); // language
    out.extend_from_slice(&[0u8; 8]); // version, characteristics
    out.extend_from_slice(data);
    while out.len() % 4 != 0 {
        out.push(0);
    }
}

/// An `.ico` file as Windows resources: its images (`RT_ICON` 1..=n) and the
/// group that lists them.
pub fn icon_resources(ico: &[u8]) -> std::io::Result<(Vec<(u16, &[u8])>, Vec<u8>)> {
    let bad = || std::io::Error::new(std::io::ErrorKind::InvalidData, "not an .ico file");
    let u16_at = |i: usize| ico.get(i..i + 2).map(|b| u16::from_le_bytes([b[0], b[1]])).ok_or_else(bad);
    let u32_at = |i: usize| ico.get(i..i + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])).ok_or_else(bad);
    if u16_at(0)? != 0 || u16_at(2)? != 1 {
        return Err(bad());
    }
    let count = u16_at(4)?;
    let mut images = Vec::new();
    let mut group = Vec::new();
    group.extend_from_slice(&[0, 0, 1, 0]);
    group.extend_from_slice(&count.to_le_bytes());
    for i in 0..count {
        let e = 6 + 16 * i as usize;
        let (size, offset) = (u32_at(e + 8)? as usize, u32_at(e + 12)? as usize);
        images.push((i + 1, ico.get(offset..offset + size).ok_or_else(bad)?));
        group.extend_from_slice(&ico[e..e + 12]); // size, colours, planes, bits, bytes
        group.extend_from_slice(&(i + 1).to_le_bytes());
    }
    Ok((images, group))
}

/// A `.res` holding the `.ico` file's images as icon group 1 (what Explorer,
/// shortcuts and `LoadImage(…, 1, IMAGE_ICON)` use) and `manifest`, if any.
pub fn write_res(ico: &[u8], manifest: Option<&str>, out: &Path) -> std::io::Result<()> {
    let (images, group) = icon_resources(ico)?;
    let mut res = Vec::new();
    res_entry(&mut res, 0, 0, 0, &[]);
    for (id, image) in images {
        res_entry(&mut res, RT_ICON, id, 0x1010, image);
    }
    res_entry(&mut res, RT_GROUP_ICON, 1, 0x1030, &group);
    if let Some(m) = manifest {
        res_entry(&mut res, RT_MANIFEST, 1, 0x1030, m.as_bytes());
    }
    std::fs::write(out, res)
}
