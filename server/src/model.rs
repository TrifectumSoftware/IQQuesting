use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use walkdir::WalkDir;

pub fn get_i64(v: &Value, key: &str) -> Option<i64> {
    v.get(key).and_then(|x| x.as_i64())
}

pub fn quest_id(v: &Value) -> Option<(i64, i64)> {
    Some((get_i64(v, "questIDHigh:4")?, get_i64(v, "questIDLow:4")?))
}

pub fn line_id(v: &Value) -> Option<(i64, i64)> {
    Some((get_i64(v, "questLineIDHigh:4")?, get_i64(v, "questLineIDLow:4")?))
}

pub fn id_key(prefix: &str, id: (i64, i64)) -> String {
    format!("{}:{}:{}", prefix, id.0, id.1)
}

pub fn parse_doc(doc: &Value) -> Result<BTreeMap<String, Value>, String> {
    let root = doc.as_object().ok_or("document must be an object")?;
    let settings = root.get("questSettings:10").ok_or("missing questSettings")?;
    if !settings.is_object() {
        return Err("questSettings must be an object".into());
    }
    let quests = root
        .get("questDatabase:9")
        .and_then(|v| v.as_object())
        .ok_or("missing questDatabase")?;
    let lines = root
        .get("questLines:9")
        .and_then(|v| v.as_object())
        .ok_or("missing questLines")?;
    let mut out = BTreeMap::new();
    out.insert("settings".to_string(), settings.clone());
    if let Some(format) = root.get("format:8") {
        out.insert("format".to_string(), format.clone());
    }
    let mut seen_q = BTreeSet::new();
    for q in quests.values() {
        let id = quest_id(q).ok_or("quest missing questID")?;
        let key = id_key("quest", id);
        if !seen_q.insert(key.clone()) {
            return Err(format!("duplicate quest id {}", key));
        }
        out.insert(key, q.clone());
    }
    let mut seen_l = BTreeSet::new();
    for l in lines.values() {
        let id = line_id(l).ok_or("quest line missing questLineID")?;
        let lkey = id_key("line", id);
        if !seen_l.insert(lkey.clone()) {
            return Err(format!("duplicate line id {}", lkey));
        }
        let mut line_props = l.as_object().cloned().ok_or("quest line must be object")?;
        let entries = line_props.remove("quests:9");
        out.insert(lkey.clone(), Value::Object(line_props));
        if let Some(entries) = entries.and_then(|e| e.as_object().cloned()) {
            for e in entries.values() {
                let qid = quest_id(e).ok_or("quest line entry missing questID")?;
                let ekey = format!("entry:{}:{}:{}:{}", id.0, id.1, qid.0, qid.1);
                out.insert(ekey, e.clone());
            }
        }
    }
    Ok(out)
}

fn parse_entity_key(key: &str) -> Option<(String, Vec<i64>)> {
    let parts: Vec<&str> = key.split(':').collect();
    match parts.first().copied()? {
        "quest" | "line" if parts.len() == 3 => Some((
            parts[0].to_string(),
            parts[1..].iter().filter_map(|p| p.parse().ok()).collect(),
        )),
        "entry" if parts.len() == 5 => Some((
            "entry".to_string(),
            parts[1..].iter().filter_map(|p| p.parse().ok()).collect(),
        )),
        _ => None,
    }
}

pub fn build_doc(entities: &BTreeMap<String, Value>) -> Result<Value, String> {
    let mut root = Map::new();
    root.insert(
        "questSettings:10".to_string(),
        entities
            .get("settings")
            .cloned()
            .ok_or("missing settings entity")?,
    );
    root.insert(
        "format:8".to_string(),
        entities
            .get("format")
            .cloned()
            .unwrap_or_else(|| Value::String("3.1.0".into())),
    );

    let mut quest_entries: Vec<(String, Value)> = Vec::new();
    let mut lines: BTreeMap<(i64, i64), Map<String, Value>> = BTreeMap::new();
    let mut line_entries: BTreeMap<(i64, i64), Vec<(String, Value)>> = BTreeMap::new();

    for (key, val) in entities {
        if key == "settings" || key == "format" {
            continue;
        }
        let Some((kind, nums)) = parse_entity_key(key) else {
            continue;
        };
        match kind.as_str() {
            "quest" if nums.len() == 2 => {
                quest_entries.push((key.clone(), val.clone()));
            }
            "line" if nums.len() == 2 => {
                if let Some(obj) = val.as_object() {
                    lines.insert((nums[0], nums[1]), obj.clone());
                }
            }
            "entry" if nums.len() == 4 => {
                line_entries
                    .entry((nums[0], nums[1]))
                    .or_default()
                    .push((format!("{}:{}", nums[2], nums[3]), val.clone()));
            }
            _ => {}
        }
    }

    quest_entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut quest_db = Map::new();
    for (idx, (_, q)) in quest_entries.into_iter().enumerate() {
        quest_db.insert(format!("{}:10", idx), q);
    }
    root.insert("questDatabase:9".to_string(), Value::Object(quest_db));

    let mut line_order: Vec<((i64, i64), Map<String, Value>)> = lines.into_iter().collect();
    line_order.sort_by(|a, b| {
        let oa = a.1.get("order:3").and_then(|v| v.as_i64()).unwrap_or(0);
        let ob = b.1.get("order:3").and_then(|v| v.as_i64()).unwrap_or(0);
        oa.cmp(&ob).then_with(|| a.0.cmp(&b.0))
    });
    let mut line_db = Map::new();
    for (idx, (id, mut line)) in line_order.into_iter().enumerate() {
        let mut entries = map_entries(line_entries.remove(&id).unwrap_or_default());
        line.insert("quests:9".to_string(), Value::Object(std::mem::take(&mut entries)));
        line_db.insert(format!("{}:10", idx), Value::Object(line));
    }
    root.insert("questLines:9".to_string(), Value::Object(line_db));
    Ok(Value::Object(root))
}

fn map_entries(mut list: Vec<(String, Value)>) -> Map<String, Value> {
    list.sort_by(|a, b| a.0.cmp(&b.0));
    let mut map = Map::new();
    for (idx, (_, v)) in list.into_iter().enumerate() {
        map.insert(format!("{}:10", idx), v);
    }
    map
}

pub fn merge_entities(
    base: &BTreeMap<String, Value>,
    client: &BTreeMap<String, Value>,
    server: &BTreeMap<String, Value>,
    admin: bool,
) -> Result<BTreeMap<String, Value>, Vec<String>> {
    let mut keys = BTreeSet::new();
    keys.extend(base.keys().cloned());
    keys.extend(client.keys().cloned());
    keys.extend(server.keys().cloned());
    let mut out = BTreeMap::new();
    let mut conflicts = Vec::new();
    for key in keys {
        let b = base.get(&key);
        let c = client.get(&key);
        let s = server.get(&key);
        let changed_client = c != b;
        let changed_server = s != b;
        let chosen = if !changed_client {
            s.cloned()
        } else if !changed_server {
            c.cloned()
        } else if c == s {
            c.cloned()
        } else if key == "settings" || key == "format" {
            if admin {
                c.cloned()
            } else {
                conflicts.push(key.clone());
                s.cloned()
            }
        } else {
            conflicts.push(key.clone());
            s.cloned()
        };
        if let Some(v) = chosen {
            out.insert(key, v);
        }
    }
    if conflicts.is_empty() {
        Ok(out)
    } else {
        Err(conflicts)
    }
}

pub fn validate_doc(doc: &Value) -> Result<Vec<String>, String> {
    let map = parse_doc(doc)?;
    let mut quest_ids = BTreeSet::new();
    let mut warnings = Vec::new();
    for (k, v) in &map {
        if k.starts_with("quest:") {
            let id = quest_id(v).unwrap();
            quest_ids.insert(id_key("quest", id));
            if let Some(pre) = v.get("preRequisites:9").and_then(|p| p.as_object()) {
                for req in pre.values() {
                    if let Some((h, l)) = quest_id(req) {
                        if !map.contains_key(&format!("quest:{}:{}", h, l)) && !quest_ids.contains(&format!("quest:{}:{}", h, l)) {
                            warnings.push(format!("missing prerequisite {}:{} from {}", h, l, k));
                        }
                    }
                }
            }
        }
    }
    let mut line_keys = BTreeSet::new();
    for (k, v) in &map {
        if k.starts_with("line:") {
            let id = line_id(v).ok_or_else(|| format!("line missing id: {}", k))?;
            line_keys.insert(id_key("line", id));
        }
    }
    for (k, _) in &map {
        if k.starts_with("entry:") {
            let parts: Vec<&str> = k.split(':').collect();
            let lid = (parts[1].parse::<i64>().unwrap_or(0), parts[2].parse::<i64>().unwrap_or(0));
            let qid = (parts[3].parse::<i64>().unwrap_or(0), parts[4].parse::<i64>().unwrap_or(0));
            if !line_keys.contains(&id_key("line", lid)) {
                warnings.push(format!("entry references missing line: {}", k));
            }
            if !quest_ids.contains(&id_key("quest", qid)) {
                warnings.push(format!("entry references missing quest: {}", k));
            }
        }
    }
    Ok(warnings)
}

pub fn import_folder(quest_dir: &Path) -> Result<Value, String> {
    let settings_path = quest_dir.join("QuestSettings.json");
    let settings_text = fs::read_to_string(&settings_path).map_err(|e| format!("{}: {}", settings_path.display(), e))?;
    let settings: Value = serde_json::from_str(&settings_text).map_err(|e| format!("settings json: {}", e))?;

    let mut root = Map::new();
    root.insert("questSettings:10".to_string(), settings.clone());
    root.insert(
        "format:8".to_string(),
        settings.get("format:8").cloned().unwrap_or_else(|| Value::String("3.1.0".into())),
    );

    let mut quests = Vec::new();
    let quests_dir = quest_dir.join("Quests");
    if quests_dir.is_dir() {
        for entry in WalkDir::new(&quests_dir).into_iter().filter_map(|e| e.ok()) {
            if entry.file_type().is_file() && entry.path().extension().and_then(|s| s.to_str()) == Some("json") {
                let text = fs::read_to_string(entry.path()).map_err(|e| format!("{}: {}", entry.path().display(), e))?;
                let q: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {}", entry.path().display(), e))?;
                if quest_id(&q).is_none() {
                    return Err(format!("missing quest id in {}", entry.path().display()));
                }
                quests.push(q);
            }
        }
    }
    let mut quest_db = Map::new();
    for (idx, q) in quests.into_iter().enumerate() {
        quest_db.insert(format!("{}:10", idx), q);
    }
    root.insert("questDatabase:9".to_string(), Value::Object(quest_db));

    let lines_dir = quest_dir.join("QuestLines");
    let mut headers: BTreeMap<(i64, i64), Value> = BTreeMap::new();
    let mut line_entries: BTreeMap<(i64, i64), Vec<Value>> = BTreeMap::new();
    if lines_dir.is_dir() {
        for entry in WalkDir::new(&lines_dir).into_iter().filter_map(|e| e.ok()) {
            if !entry.file_type().is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy();
            if name == "QuestLine.json" {
                let text = fs::read_to_string(entry.path()).map_err(|e| format!("{}: {}", entry.path().display(), e))?;
                let line: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {}", entry.path().display(), e))?;
                let id = line_id(&line).ok_or_else(|| format!("missing line id in {}", entry.path().display()))?;
                headers.insert(id, line);
            } else if name.ends_with(".json") {
                let text = fs::read_to_string(entry.path()).map_err(|e| format!("{}: {}", entry.path().display(), e))?;
                let item: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {}", entry.path().display(), e))?;
                let qid = quest_id(&item).ok_or_else(|| format!("missing quest id in {}", entry.path().display()))?;
                let line_folder = entry.path().parent().and_then(|p| p.parent()).and_then(|p| p.file_name()).map(|s| s.to_string_lossy().to_string());
                let _ = line_folder;
                let folder_header_path = entry.path().parent().map(|p| p.join("QuestLine.json"));
                if let Some(hp) = folder_header_path {
                    if let Ok(t) = fs::read_to_string(&hp) {
                        if let Ok(h) = serde_json::from_str::<Value>(&t) {
                            if let Some(lid) = line_id(&h) {
                                let _ = qid;
                                line_entries.entry(lid).or_default().push(item);
                            }
                        }
                    }
                }
            }
        }
    }

    let order_text = fs::read_to_string(quest_dir.join("QuestLinesOrder.txt")).unwrap_or_default();
    let mut ordered_ids: Vec<(i64, i64)> = Vec::new();
    for line in order_text.lines() {
        let Some((uuid_part, _)) = line.split_once(':') else { continue };
        if let Ok(uuid) = java_uuid(uuid_part.trim()) {
            if headers.contains_key(&uuid) {
                ordered_ids.push(uuid);
            }
        }
    }
    for id in headers.keys() {
        if !ordered_ids.contains(id) {
            ordered_ids.push(*id);
        }
    }
    let mut line_db = Map::new();
    for (idx, id) in ordered_ids.into_iter().enumerate() {
        let Some(mut line) = headers.remove(&id) else { continue };
        if let Some(obj) = line.as_object_mut() {
            obj.insert("order:3".to_string(), Value::from(idx as i64));
            let mut entries = Map::new();
            for (ei, item) in line_entries.remove(&id).unwrap_or_default().into_iter().enumerate() {
                entries.insert(format!("{}:10", ei), item);
            }
            obj.insert("quests:9".to_string(), Value::Object(entries));
        }
        line_db.insert(format!("{}:10", idx), line);
    }
    root.insert("questLines:9".to_string(), Value::Object(line_db));
    Ok(Value::Object(root))
}

fn java_uuid(s: &str) -> Result<(i64, i64), ()> {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::URL_SAFE.decode(s).map_err(|_| ())?;
    let bytes: [u8; 16] = b64.try_into().map_err(|_| ())?;
    let hi = i64::from_be_bytes(bytes[0..8].try_into().map_err(|_| ())?);
    let lo = i64::from_be_bytes(bytes[8..16].try_into().map_err(|_| ())?);
    Ok((hi, lo))
}

pub fn gzip_doc(doc: &Value) -> Result<Vec<u8>, String> {
    let json = serde_json::to_vec(doc).map_err(|e| e.to_string())?;
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    enc.write_all(&json).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
}

pub fn write_snapshot_zip(
    out_path: &Path,
    gz_bytes: &[u8],
    resources_dir: Option<&Path>,
) -> Result<(), String> {
    if let Some(parent) = out_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let file = fs::File::create(out_path).map_err(|e| e.to_string())?;
    let mut zw = zip::ZipWriter::new(file);
    let opts = zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    zw.start_file("DefaultQuests.json.gz", opts).map_err(|e| e.to_string())?;
    zw.write_all(gz_bytes).map_err(|e| e.to_string())?;
    if let Some(dir) = resources_dir {
        if dir.is_dir() {
            for entry in WalkDir::new(dir).into_iter().filter_map(|e| e.ok()) {
                if !entry.file_type().is_file() {
                    continue;
                }
                let rel = entry.path().strip_prefix(dir).map_err(|e| e.to_string())?;
                let name = format!("resources/{}", rel.to_string_lossy().replace('\\', "/"));
                zw.start_file(name, opts).map_err(|e| e.to_string())?;
                let mut f = fs::File::open(entry.path()).map_err(|e| e.to_string())?;
                let mut buf = Vec::new();
                f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
                zw.write_all(&buf).map_err(|e| e.to_string())?;
            }
        }
    }
    zw.finish().map_err(|e| e.to_string())?;
    Ok(())
}
