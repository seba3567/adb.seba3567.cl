//! Parser de líneas `threadtime` sobre bytes crudos (sin UTF-8 intermedio).
//! `MM-DD HH:MM:SS.mmm  PID  TID L TAG: message`

use crate::model::{level_index, Entry, MSG_CAP, TAG_CAP, TS_CAP};

fn is_space(b: u8) -> bool {
    b.is_ascii_whitespace()
}

fn take_token<'a>(line: &'a [u8], pos: &mut usize) -> Option<&'a [u8]> {
    while *pos < line.len() && is_space(line[*pos]) {
        *pos += 1;
    }
    if *pos >= line.len() {
        return None;
    }
    let start = *pos;
    while *pos < line.len() && !is_space(line[*pos]) {
        *pos += 1;
    }
    Some(&line[start..*pos])
}

fn parse_u32(raw: &[u8]) -> Option<u32> {
    if raw.is_empty() {
        return None;
    }
    let mut value: u32 = 0;
    for &b in raw {
        if !b.is_ascii_digit() {
            return None;
        }
        value = value.checked_mul(10)?.checked_add(u32::from(b - b'0'))?;
    }
    Some(value)
}

fn trim_ascii(mut value: &[u8]) -> &[u8] {
    while let Some((first, rest)) = value.split_first() {
        if is_space(*first) {
            value = rest;
        } else {
            break;
        }
    }
    while let Some((last, rest)) = value.split_last() {
        if is_space(*last) {
            value = rest;
        } else {
            break;
        }
    }
    value
}

pub(crate) fn parse_threadtime(line: &[u8], entry: &mut Entry) -> bool {
    let mut pos = 0usize;
    let Some(date) = take_token(line, &mut pos) else {
        return false;
    };
    let Some(time) = take_token(line, &mut pos) else {
        return false;
    };
    let Some(pid_raw) = take_token(line, &mut pos) else {
        return false;
    };
    let Some(tid_raw) = take_token(line, &mut pos) else {
        return false;
    };
    let Some(level_raw) = take_token(line, &mut pos) else {
        return false;
    };

    if date.len() != 5 || date[2] != b'-' || !date.is_ascii() {
        return false;
    }
    if time.len() < 8 || !time.contains(&b':') || !time.is_ascii() {
        return false;
    }
    if level_raw.len() != 1 {
        return false;
    }
    let Some(level) = level_index(level_raw[0]) else {
        return false;
    };
    let Some(pid) = parse_u32(pid_raw) else {
        return false;
    };
    let Some(tid) = parse_u32(tid_raw) else {
        return false;
    };

    while pos < line.len() && is_space(line[pos]) {
        pos += 1;
    }
    if pos > line.len() {
        return false;
    }
    let rest = &line[pos..];
    let (tag_raw, msg_raw) = match rest.iter().position(|&b| b == b':') {
        Some(idx) => (&rest[..idx], &rest[idx + 1..]),
        None => (rest, &[][..]),
    };
    let tag = trim_ascii(tag_raw);
    let msg = trim_ascii(msg_raw);

    let time_len = time.len().min(TS_CAP - 6);
    entry.ts[..5].copy_from_slice(date);
    entry.ts[5] = b' ';
    entry.ts[6..6 + time_len].copy_from_slice(&time[..time_len]);
    entry.ts_len = (6 + time_len) as u8;
    entry.pid = pid;
    entry.tid = tid;
    entry.level = level;

    let tag_len = tag.len().min(TAG_CAP);
    entry.tag[..tag_len].copy_from_slice(&tag[..tag_len]);
    entry.tag_len = tag_len as u8;

    let msg = trim_start_ascii(msg);
    let msg_len = msg.len().min(MSG_CAP);
    entry.msg[..msg_len].copy_from_slice(&msg[..msg_len]);
    entry.msg_len = msg_len as u16;
    true
}

fn trim_start_ascii(mut value: &[u8]) -> &[u8] {
    while let Some((first, rest)) = value.split_first() {
        if is_space(*first) {
            value = rest;
        } else {
            break;
        }
    }
    value
}
