//! Modelo compacto sin heap: todo se guarda en buffers de tamaño fijo.

pub(crate) const TS_CAP: usize = 24;
pub(crate) const TAG_CAP: usize = 64;
pub(crate) const MSG_CAP: usize = 512;
pub(crate) const MAX_ENTRIES: usize = 4_000;

#[derive(Clone, Copy)]
pub(crate) struct Entry {
    pub ts: [u8; TS_CAP],
    pub ts_len: u8,
    pub pid: u32,
    pub tid: u32,
    pub level: u8,
    pub tag: [u8; TAG_CAP],
    pub tag_len: u8,
    pub msg: [u8; MSG_CAP],
    pub msg_len: u16,
}

impl Entry {
    pub(crate) const EMPTY: Entry = Entry {
        ts: [0; TS_CAP],
        ts_len: 0,
        pid: 0,
        tid: 0,
        level: 0,
        tag: [0; TAG_CAP],
        tag_len: 0,
        msg: [0; MSG_CAP],
        msg_len: 0,
    };

    pub(crate) fn ts(&self) -> &[u8] {
        &self.ts[..(self.ts_len as usize).min(TS_CAP)]
    }

    pub(crate) fn tag(&self) -> &[u8] {
        &self.tag[..(self.tag_len as usize).min(TAG_CAP)]
    }

    pub(crate) fn msg(&self) -> &[u8] {
        &self.msg[..(self.msg_len as usize).min(MSG_CAP)]
    }
}

pub(crate) fn level_index(ch: u8) -> Option<u8> {
    match ch {
        b'V' => Some(0),
        b'D' => Some(1),
        b'I' => Some(2),
        b'W' => Some(3),
        b'E' => Some(4),
        b'F' | b'A' => Some(5),
        b'S' => Some(6),
        _ => None,
    }
}

pub(crate) fn level_byte(level: u8) -> u8 {
    match level {
        0 => b'V',
        1 => b'D',
        2 => b'I',
        3 => b'W',
        4 => b'E',
        5 => b'F',
        6 => b'S',
        _ => b'I',
    }
}
