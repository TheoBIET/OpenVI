//! The world as the game draws it: a tree of stand-ins. A few hundred models cover the whole map; each gives way to
//! finer ones as one comes closer, down to the entities drawn up close. Who stands for whom is not stored outright:
//! SixNG finds it (`lodlinks`), and what comes of it is kept for the state of `levels.rpf`.

use std::collections::{BTreeMap, HashMap};
use std::io::BufRead;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use anyhow::{Context, Result, anyhow};
use rayon::prelude::*;
use serde::Deserialize;
use sixng_core::classify::Kind;
use sixng_core::export::Workspace;
use sixng_core::lodlinks::{self, ArchLod};
use sixng_core::meta7a::{Entity, map_file};
use sixng_core::resource::Resource;
use sixng_core::scan::Entry;

use crate::area::model_of;
use crate::map::MAP_ARCHIVE;
use crate::shelf::Shelf;

/// Entities without a stand-in that are seen from this far, or farther, are part of the tree, metres.
const ALONE: f32 = 260.0;

/// One model of the tree, placed (glTF space: Y-up, metres).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Node {
    /// Its model in `levels.rpf`: the offset, and above it its place in a dictionary (see `shelf.rs`).
    pub offset: u64,
    pub translation: [f32; 3],
    pub rotation: [f32; 4],
    pub scale: [f32; 3],
    /// Closer than this, what it stands for is drawn instead, metres; 0 when it stands for nothing.
    pub children_within: f32,
    /// Farther than this it is not drawn, metres.
    pub drawn_within: f32,
    /// The node that stands for it: -1 for none.
    pub parent: i32,
    /// 4 the coarsest, 0 drawn up close.
    pub level: u32,
}

/// Bytes of a [`Node`] in [`Tree::bytes`].
pub const NODE_BYTES: usize = 64;

/// The tree, and which node stands for which entity drawn up close.
#[derive(Debug, Default, PartialEq)]
pub struct Tree {
    /// Coarsest first: a parent always comes before its children.
    pub nodes: Vec<Node>,
    /// By map file, then by place in it.
    leaves: HashMap<u64, HashMap<u32, u32>>,
    /// How far models are drawn from, by archetype, metres.
    distances: HashMap<u32, f32>,
}

impl Tree {
    /// The nodes as little-endian bytes, [`NODE_BYTES`] each: the offset (f64), translation, rotation, scale, both
    /// distances (f32), the parent (i32) and the level (u32).
    pub fn bytes(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(self.nodes.len() * NODE_BYTES);
        for node in &self.nodes {
            bytes.extend_from_slice(&(node.offset as f64).to_le_bytes());
            let values = node.translation.iter().chain(&node.rotation).chain(&node.scale);
            for value in values.chain([&node.children_within, &node.drawn_within]) {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
            bytes.extend_from_slice(&node.parent.to_le_bytes());
            bytes.extend_from_slice(&node.level.to_le_bytes());
        }
        bytes
    }

    fn read_nodes(bytes: &[u8]) -> Vec<Node> {
        let (records, _) = bytes.as_chunks::<NODE_BYTES>();
        records
            .iter()
            .map(|record| {
                let four = |at: usize| [record[at], record[at + 1], record[at + 2], record[at + 3]];
                let float = |index: usize| f32::from_le_bytes(four(8 + index * 4));
                let offset = f64::from_le_bytes(std::array::from_fn(|at| record[at]));
                Node {
                    offset: offset as u64,
                    translation: std::array::from_fn(float),
                    rotation: std::array::from_fn(|at| float(3 + at)),
                    scale: std::array::from_fn(|at| float(7 + at)),
                    children_within: float(10),
                    drawn_within: float(11),
                    parent: i32::from_le_bytes(four(56)),
                    level: u32::from_le_bytes(four(60)),
                }
            })
            .collect()
    }

    fn leaf_bytes(&self) -> Vec<u8> {
        let mut bytes = Vec::new();
        for (file, leaves) in &self.leaves {
            for (place, node) in leaves {
                bytes.extend_from_slice(&file.to_le_bytes());
                bytes.extend_from_slice(&place.to_le_bytes());
                bytes.extend_from_slice(&node.to_le_bytes());
            }
        }
        bytes
    }

    fn read_leaves(bytes: &[u8]) -> HashMap<u64, HashMap<u32, u32>> {
        let mut leaves: HashMap<u64, HashMap<u32, u32>> = HashMap::new();
        for record in bytes.as_chunks::<16>().0 {
            let file = u64::from_le_bytes(std::array::from_fn(|at| record[at]));
            let place = u32::from_le_bytes(std::array::from_fn(|at| record[8 + at]));
            let node = u32::from_le_bytes(std::array::from_fn(|at| record[12 + at]));
            leaves.entry(file).or_default().insert(place, node);
        }
        leaves
    }

    /// The node that stands for entity `place` of the map file at `file`.
    pub(crate) fn stand_in(&self, file: u64, place: usize) -> Option<u32> {
        self.leaves.get(&file)?.get(&(place as u32)).copied()
    }

    /// How far a model is drawn from.
    pub(crate) fn distance(&self, archetype: u32) -> Option<f32> {
        self.distances.get(&archetype).copied()
    }

    /// How far `entity` is drawn from: its own distance, else its archetype's.
    pub(crate) fn drawn_from(&self, entity: &Entity) -> f32 {
        own_distance(entity)
            .or_else(|| self.distance(entity.archetype))
            .unwrap_or(120.0)
    }

    /// Whether an entity without a stand-in is a node of the tree rather than of a cell.
    pub(crate) fn holds(&self, entity: &Entity) -> bool {
        entity.lod["level"] == "ORPHAN_HD" && self.drawn_from(entity) >= ALONE
    }
}

fn positive(value: &serde_json::Value) -> Option<f32> {
    let value = value.as_f64()? as f32;
    (value.is_finite() && value > 0.0).then_some(value)
}

fn own_distance(entity: &Entity) -> Option<f32> {
    positive(&entity.lod["lod_dist"])
}

/// The level of a stand-in, coarsest highest; `None` for what is drawn up close.
fn level_of(entity: &Entity) -> Option<u32> {
    match entity.lod["level"].as_str()? {
        "LOD" => Some(1),
        "SLOD1" => Some(2),
        "SLOD2" => Some(3),
        "SLOD3" => Some(4),
        "SLOD4" => Some(5),
        _ => None,
    }
}

/// One entity kept for the tree: where it is (map file and place in it) and what it is.
struct Kept {
    file: u64,
    place: u32,
    node: Node,
}

/// The stand-ins of a map file, and the entities alone seen from afar.
fn kept_of(offset: u64, entities: &[Entity], distances: &HashMap<u32, f32>, shelf: &Shelf) -> Vec<Kept> {
    entities
        .iter()
        .enumerate()
        .filter_map(|(place, entity)| {
            // Entities left at the origin are not placed in the world (unplaced templates).
            let unplaced = entity.position[0].abs() < 1.0 && entity.position[1].abs() < 1.0;
            let sound = entity.position.iter().all(|value| value.is_finite());
            if unplaced || !sound || entity.render == Some(false) {
                return None;
            }
            let drawn = own_distance(entity)
                .or_else(|| distances.get(&entity.archetype).copied())
                .unwrap_or(120.0);
            let level = match level_of(entity) {
                Some(level) => level,
                None if entity.lod["level"] == "ORPHAN_HD" && drawn >= ALONE => 0,
                None => return None,
            };
            Some(Kept {
                file: offset,
                place: place as u32,
                node: Node {
                    offset: model_of(entity, shelf)?,
                    translation: entity.gltf.translation,
                    rotation: entity.gltf.rotation,
                    scale: entity.gltf.scale,
                    children_within: if level == 0 {
                        0.0
                    } else {
                        positive(&entity.lod["child_lod_dist"]).unwrap_or(0.0)
                    },
                    drawn_within: drawn,
                    parent: -1,
                    level,
                },
            })
        })
        .collect()
}

/// A line of SixNG's list of parents: the map file, and for each of its entities which other stands for it.
#[derive(Deserialize)]
struct Line {
    map: String,
    parents: Vec<Link>,
}

#[derive(Deserialize)]
struct Link {
    index: u32,
    kind: String,
    map: String,
    #[serde(default)]
    parent_index: Option<u32>,
    #[serde(default)]
    level_ok: Option<bool>,
}

/// Offset of an entry from its id (`levels.rpf@1a2b`).
fn offset_of(id: &str) -> Option<u64> {
    u64::from_str_radix(id.rsplit('@').next()?, 16).ok()
}

/// Links `kept` (coarsest first) by the lines of SixNG's list.
fn link(mut kept: Vec<Kept>, lines: impl Iterator<Item = String>, distances: HashMap<u32, f32>) -> Tree {
    kept.sort_by(|a, b| {
        b.node
            .level
            .cmp(&a.node.level)
            .then(a.file.cmp(&b.file))
            .then(a.place.cmp(&b.place))
    });
    let by_place: HashMap<(u64, u32), u32> = kept
        .iter()
        .enumerate()
        .map(|(id, kept)| ((kept.file, kept.place), id as u32))
        .collect();
    let mut leaves: HashMap<u64, HashMap<u32, u32>> = HashMap::new();
    let mut nodes: Vec<Node> = kept.into_iter().map(|kept| kept.node).collect();
    for line in lines {
        let Ok(line) = serde_json::from_str::<Line>(&line) else {
            continue;
        };
        let Some(file) = offset_of(&line.map) else { continue };
        for found in line.parents {
            if found.kind != "entity" || found.level_ok == Some(false) {
                continue;
            }
            let parent = offset_of(&found.map)
                .zip(found.parent_index)
                .and_then(|place| by_place.get(&place).copied());
            let Some(parent) = parent else { continue };
            match by_place.get(&(file, found.index)) {
                // Coarser ones come first: a node is never its own ancestor.
                Some(child) if parent < *child => nodes[*child as usize].parent = parent as i32,
                Some(_) => {}
                None => {
                    leaves.entry(file).or_default().insert(found.index, parent);
                }
            }
        }
    }
    // What stands for nothing never gives way.
    let mut stands = vec![false; nodes.len()];
    for node in &nodes {
        if let Ok(parent) = usize::try_from(node.parent) {
            stands[parent] = true;
        }
    }
    for parent in leaves.values().flat_map(HashMap::values) {
        stands[*parent as usize] = true;
    }
    for (node, stands) in nodes.iter_mut().zip(stands) {
        if !stands {
            node.children_within = 0.0;
        }
    }
    Tree {
        nodes,
        leaves,
        distances,
    }
}

type Loaded = (String, Arc<Tree>);

/// The tree for the current state of `levels.rpf` (scanned before): from memory, from its cache, or built (the first
/// time reads every map file twice: minutes; `progress` counts them).
pub fn tree(
    game_root: &Path,
    work_dir: &Path,
    progress: impl Fn(u64, u64) + Send + Sync + 'static,
) -> Result<Arc<Tree>> {
    static MEMORY: OnceLock<Mutex<Option<Loaded>>> = OnceLock::new();
    let workspace = Workspace::new(game_root, work_dir);
    let index_dir = workspace.index_dir();
    let scan = crate::index_cache::load(&index_dir, MAP_ARCHIVE)?;
    let state = format!("{}_{}", scan.size, scan.mtime);
    let memory = MEMORY.get_or_init(Default::default);
    // Held while it is built: two builds at once would write the same files.
    let mut held = memory.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some((known, tree)) = held.as_ref()
        && *known == state
    {
        return Ok(Arc::clone(tree));
    }
    let file = |part: &str| index_dir.join(format!("world2.{state}.{part}"));
    let cached = || {
        let nodes = std::fs::read(file("nodes")).ok()?;
        let leaves = std::fs::read(file("leaves")).ok()?;
        let distances: Vec<(u32, f32)> = serde_json::from_slice(&std::fs::read(file("json")).ok()?).ok()?;
        Some(Tree {
            nodes: Tree::read_nodes(&nodes),
            leaves: Tree::read_leaves(&leaves),
            distances: distances.into_iter().collect(),
        })
    };
    let tree = match cached() {
        Some(tree) => tree,
        None => {
            let tree = build(&workspace, &scan.entries, progress)?;
            for entry in std::fs::read_dir(&index_dir)?.flatten() {
                if entry.file_name().to_string_lossy().starts_with("world") {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
            std::fs::write(file("nodes"), tree.bytes()).context("writing the tree of the world")?;
            std::fs::write(file("leaves"), tree.leaf_bytes())?;
            let distances: Vec<(u32, f32)> = tree.distances.iter().map(|(hash, far)| (*hash, *far)).collect();
            std::fs::write(file("json"), serde_json::to_vec(&distances)?)?;
            // SixNG's own list is ten times as large, and has been read.
            let _ = std::fs::remove_file(lodlinks::parents_path(&workspace));
            tree
        }
    };
    let tree = Arc::new(tree);
    *held = Some((state, Arc::clone(&tree)));
    Ok(tree)
}

fn build(
    workspace: &Workspace,
    entries: &[Entry],
    progress: impl Fn(u64, u64) + Send + Sync + 'static,
) -> Result<Tree> {
    let archive = workspace.resolve(MAP_ARCHIVE)?;
    let metas: Vec<&Entry> = entries
        .iter()
        .filter(|entry| entry.kind == Kind::Resource && entry.sub == "7a")
        .collect();
    let total = metas.len() as u64;
    let report = Arc::new(progress);
    let counting = Arc::clone(&report);
    lodlinks::build(
        workspace,
        &archive,
        &metas,
        Arc::new(move |_, done, _| counting(done, total * 2)),
    )?;
    let known: HashMap<u32, ArchLod> = lodlinks::load_archetype_lod(workspace);
    let distances: HashMap<u32, f32> = known
        .iter()
        .filter(|(_, lod)| lod.lod_dist.is_finite() && lod.lod_dist > 0.0)
        .map(|(hash, lod)| (*hash, lod.lod_dist))
        .collect();
    let names = sixng_core::export::model_names(workspace);
    let shelf = Shelf::load(&workspace.index_dir())?;
    let done = std::sync::atomic::AtomicU64::new(0);
    let kept: Vec<Kept> = metas
        .par_iter()
        .flat_map_iter(|entry| {
            let count = done.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            if count.is_multiple_of(500) || count == total {
                report(total + count, total * 2);
            }
            let read = || {
                let resource = Resource::load_sys(&archive.path, entry).ok()?;
                let file = map_file(&resource, &names)?;
                Some(kept_of(entry.off, &file.entities, &distances, &shelf))
            };
            read().unwrap_or_default()
        })
        .collect();
    let list = std::fs::File::open(lodlinks::parents_path(workspace)).map_err(|error| anyhow!(error))?;
    let lines = std::io::BufReader::new(list).lines().map_while(Result::ok);
    Ok(link(kept, lines, distances))
}

/// How many nodes of each level a tree has, coarsest first (to log, and to test).
pub fn levels(tree: &Tree) -> Vec<(u32, usize)> {
    let mut counts: BTreeMap<u32, usize> = BTreeMap::new();
    for node in &tree.nodes {
        *counts.entry(node.level).or_default() += 1;
    }
    counts.into_iter().rev().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kept(file: u64, place: u32, level: u32) -> Kept {
        Kept {
            file,
            place,
            node: Node {
                offset: u64::from(place) + 100,
                translation: [1.0, 2.0, 3.0],
                rotation: [0.0, 0.0, 0.0, 1.0],
                scale: [1.0; 3],
                children_within: 100.0 * level as f32,
                drawn_within: 500.0,
                parent: -1,
                level,
            },
        }
    }

    fn linked() -> Tree {
        let lines = [
            // The finer stand-in of file 2 belongs to the coarser of file 1.
            r#"{"map":"levels.rpf@2","parents":[{"index":0,"kind":"entity","map":"levels.rpf@1","parent_index":0,"level_ok":true}]}"#,
            // Entities drawn up close: one of a stand-in, one of a batch, one mislinked, one of nothing known.
            r#"{"map":"levels.rpf@3","parents":[
                {"index":7,"kind":"entity","map":"levels.rpf@2","parent_index":0,"level_ok":true},
                {"index":8,"kind":"batch","map":"levels.rpf@2","batch":1},
                {"index":9,"kind":"entity","map":"levels.rpf@1","parent_index":0,"level_ok":false},
                {"index":10,"kind":"entity","map":"levels.rpf@9","parent_index":0,"level_ok":true}]}"#,
            "not json",
        ];
        link(
            vec![kept(2, 0, 1), kept(1, 0, 2), kept(4, 0, 2)],
            lines.into_iter().map(|line| line.replace('\n', "")),
            HashMap::from([(5, 80.0)]),
        )
    }

    #[test]
    fn stand_ins_are_linked_coarsest_first() {
        let tree = linked();
        assert_eq!(levels(&tree), [(2, 2), (1, 1)]);
        assert_eq!(tree.nodes[2].parent, 0);
        assert_eq!(tree.stand_in(3, 7), Some(2));
        assert_eq!(tree.stand_in(3, 8), None);
        assert_eq!(tree.stand_in(3, 9), None);
        assert_eq!(tree.stand_in(3, 10), None);
        // One that stands for nothing never gives way.
        assert_eq!(tree.nodes[0].children_within, 200.0);
        assert_eq!(tree.nodes[1].children_within, 0.0);
        assert_eq!(tree.distance(5), Some(80.0));
    }

    #[test]
    fn the_tree_reads_back_from_its_bytes() {
        let tree = linked();
        assert_eq!(tree.bytes().len(), 3 * NODE_BYTES);
        assert_eq!(Tree::read_nodes(&tree.bytes()), tree.nodes);
        assert_eq!(Tree::read_leaves(&tree.leaf_bytes()), tree.leaves);
    }

    #[test]
    fn ids_hold_the_offset() {
        assert_eq!(offset_of("levels.rpf@1a"), Some(26));
        assert_eq!(offset_of("nothing"), None);
    }
}
