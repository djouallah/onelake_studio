# The Delta tables the lake is tested on: python make_tables.py <folder> [case [step]]
#
# Each case is a folder under <folder>, written by delta-rs, and where delta-rs can't write a feature (deletion
# vectors, a checkpoint in parts) the log is written here as Spark would. cases.json says what was made, and
# why a case was skipped if delta-rs refused it. `churn` is written a step at a time, so a test can follow it:
#   python make_tables.py <folder> churn <step>
import json, os, shutil, struct, sys, time, uuid, zlib, datetime, decimal
import pyarrow as pa, pyarrow.parquet as pq
from deltalake import DeltaTable, write_deltalake
from pyroaring import BitMap

OUT = sys.argv[1]
Z85 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?&<>()[]{}@%$#'

def z85(b):
    out = ''
    for i in range(0, len(b), 4):
        n = struct.unpack('>I', b[i:i + 4])[0]; chunk = ''
        for _ in range(5): chunk = Z85[n % 85] + chunk; n //= 85
        out += chunk
    return out

def bitmap(rows):
    """A deletion vector's bytes: the magic, then a 64-bit roaring array of one 32-bit bitmap."""
    return struct.pack('<I', 1681511377) + struct.pack('<q', 1) + struct.pack('<I', 0) + BitMap(rows).serialize()

def blob(rows):
    data = bitmap(rows)
    return struct.pack('>I', len(data)) + data + struct.pack('>I', zlib.crc32(data))

def rows(lo, hi, extra=False):
    d = {'id': pa.array(range(lo, hi), pa.int64()),
         'region': pa.array([['north', 'south', 'east'][i % 3] for i in range(lo, hi)]),
         'amount': pa.array([float(i % 97) for i in range(lo, hi)])}
    if extra: d['note'] = pa.array([f'n{i}' for i in range(lo, hi)])
    return pa.table(d)

def log_dir(p): return f'{p}/_delta_log'

def live_adds(p):
    adds, proto = {}, None
    for f in sorted(os.listdir(log_dir(p))):
        if f.endswith('.json'):
            for line in open(f'{log_dir(p)}/{f}'):
                a = json.loads(line)
                if 'remove' in a: adds.pop(a['remove']['path'], None)
                if 'add' in a: adds[a['add']['path']] = a['add']
                if 'protocol' in a: proto = a['protocol']
    return adds, proto

def commit(p, actions):
    v = max(int(f[:20]) for f in os.listdir(log_dir(p)) if f.endswith('.json')) + 1
    with open(f'{log_dir(p)}/{v:020d}.json', 'w') as o:
        for a in actions: o.write(json.dumps(a) + '\n')

def with_dvs(p, targets, store):
    """A commit that puts a deletion vector on each target file, as Spark writes one: 'u' packs them in one .bin
    under a prefix folder, named by a Z85 UUID; 'i' writes each inline in the log."""
    adds, proto = live_adds(p)
    now = int(time.time() * 1000)
    p2 = dict(proto); p2['minReaderVersion'] = 3; p2['minWriterVersion'] = 7
    p2['readerFeatures'] = sorted(set(proto.get('readerFeatures') or []) | {'deletionVectors'})
    p2['writerFeatures'] = sorted(set(proto.get('writerFeatures') or []) | {'deletionVectors'})
    acts = [{'commitInfo': {'timestamp': now, 'operation': 'DELETE'}}, {'protocol': p2}]
    if store == 'u':
        u = uuid.uuid4(); os.makedirs(f'{p}/ab', exist_ok=True); buf = b'\x01'
    for path, deleted in targets(sorted(adds)):
        a = adds[path]
        if store == 'u':
            b = blob(deleted); off = len(buf); buf += b
            dv = {'storageType': 'u', 'pathOrInlineDv': 'ab' + z85(u.bytes), 'offset': off, 'sizeInBytes': len(b) - 8, 'cardinality': len(deleted)}
        else:
            data = bitmap(deleted); padded = data + b'\x00' * (-len(data) % 4)
            dv = {'storageType': 'i', 'pathOrInlineDv': z85(padded), 'sizeInBytes': len(data), 'cardinality': len(deleted)}
        # The remove names the file as it was, its old deletion vector included: Delta knows a file by both.
        rm = {'path': path, 'deletionTimestamp': now, 'dataChange': True, 'extendedFileMetadata': True,
              'partitionValues': a.get('partitionValues', {}), 'size': a['size']}
        if a.get('deletionVector'): rm['deletionVector'] = a['deletionVector']
        acts.append({'remove': rm})
        acts.append({'add': {**a, 'deletionVector': dv, 'dataChange': True, 'modificationTime': now}})
    if store == 'u': open(f'{p}/ab/deletion_vector_{u}.bin', 'wb').write(buf)
    commit(p, acts)

def split_checkpoint(p):
    """The latest checkpoint rewritten in two parts, as a writer does for a big table."""
    v = DeltaTable(p).version()
    single = f'{log_dir(p)}/{v:020d}.checkpoint.parquet'
    t = pq.read_table(single)
    half = t.num_rows // 2
    for i, part in enumerate((t.slice(0, half), t.slice(half)), 1):
        pq.write_table(part, f'{log_dir(p)}/{v:020d}.checkpoint.{i:010d}.0000000002.parquet')
    os.remove(single)
    lc = f'{log_dir(p)}/_last_checkpoint'
    if os.path.exists(lc):
        d = json.load(open(lc)); d['parts'] = 2; json.dump(d, open(lc, 'w'))

def case_plain(p):
    for k in range(5): write_deltalake(p, rows(k * 1000, (k + 1) * 1000), mode='append')

def case_evolve(p):
    write_deltalake(p, rows(0, 1000), mode='append')
    write_deltalake(p, rows(1000, 2000, extra=True), mode='append', schema_mode='merge')

def case_part_strings(p):
    vals = ['plain', 'with space', 'slash/inside', 'é accent', '50%', 'a=b', None, 'colon:x']
    t = pa.table({'id': pa.array(range(len(vals) * 10), pa.int64()), 'k': pa.array([vals[i % len(vals)] for i in range(len(vals) * 10)])})
    write_deltalake(p, t, mode='append', partition_by=['k'])

def case_part_multi(p):
    n = 600
    t = pa.table({'id': pa.array(range(n), pa.int64()), 'year': pa.array([2020 + i % 3 for i in range(n)], pa.int32()),
                  'day': pa.array([datetime.date(2024, 1, 1 + i % 4) for i in range(n)]), 'v': pa.array([float(i) for i in range(n)])})
    write_deltalake(p, t, mode='append', partition_by=['year', 'day'])

def case_nested(p):
    n = 300
    t = pa.table({
        'id': pa.array(range(n), pa.int64()),
        's': pa.array([{'a': i, 'b': f'x{i}', 'inner': {'c': float(i)}} for i in range(n)]),
        'l': pa.array([[i, i + 1, i + 2] if i % 5 else None for i in range(n)], pa.list_(pa.int64())),
        'ls': pa.array([[{'k': i}] for i in range(n)]),
        'm': pa.array([[('a', i), ('b', i * 2)] for i in range(n)], pa.map_(pa.string(), pa.int64())),
    })
    write_deltalake(p, t, mode='append')

def case_types(p):
    n = 200
    t = pa.table({
        'i8': pa.array([i % 127 for i in range(n)], pa.int8()), 'i16': pa.array([i for i in range(n)], pa.int16()),
        'i32': pa.array([i for i in range(n)], pa.int32()), 'f32': pa.array([i / 3 for i in range(n)], pa.float32()),
        'dec': pa.array([decimal.Decimal(i) / 100 for i in range(n)], pa.decimal128(18, 2)),
        'dec38': pa.array([decimal.Decimal(i) * 10 ** 20 for i in range(n)], pa.decimal128(38, 0)),
        'bin': pa.array([bytes([i % 256, 1, 2]) for i in range(n)], pa.binary()), 'flag': pa.array([i % 2 == 0 for i in range(n)]),
        'd': pa.array([datetime.date(2000, 1, 1) + datetime.timedelta(days=i) for i in range(n)]),
        'ts': pa.array([datetime.datetime(2024, 1, 1, tzinfo=datetime.timezone.utc) + datetime.timedelta(minutes=i) for i in range(n)], pa.timestamp('us', tz='UTC')),
        'ts_ntz': pa.array([datetime.datetime(2024, 1, 1) + datetime.timedelta(minutes=i) for i in range(n)], pa.timestamp('us')),
        'txt': pa.array([None if i % 7 == 0 else f'text {i}' for i in range(n)]),
    })
    write_deltalake(p, t, mode='append')

def case_names(p):
    t = pa.table({'id': pa.array(range(50), pa.int64()), 'with space': pa.array(range(50)), 'MixedCase': pa.array(range(50)), 'dot.ted': pa.array(range(50))})
    write_deltalake(p, t, mode='append')

def case_empty(p):
    DeltaTable.create(p, schema=pa.schema([('id', pa.int64()), ('v', pa.string())]))

def case_checkpoint(p):
    for k in range(25):
        write_deltalake(p, rows(k * 100, (k + 1) * 100), mode='append')
        if k == 12: DeltaTable(p).create_checkpoint()

def case_checkpoint_parts(p):
    for k in range(6): write_deltalake(p, rows(k * 100, (k + 1) * 100), mode='append')
    DeltaTable(p).create_checkpoint()
    split_checkpoint(p)
    write_deltalake(p, rows(600, 700), mode='append')

def case_dv_packed(p):
    for k in range(4): write_deltalake(p, rows(k * 1000, (k + 1) * 1000), mode='append')
    with_dvs(p, lambda paths: [(paths[0], [0, 1, 2]), (paths[1], [10, 999]), (paths[2], list(range(100, 150)))], 'u')

def case_dv_inline(p):
    for k in range(2): write_deltalake(p, rows(k * 1000, (k + 1) * 1000), mode='append')
    with_dvs(p, lambda paths: [(paths[0], [5, 6, 7]), (paths[1], [0])], 'i')

def case_dv_partitioned(p):
    write_deltalake(p, rows(0, 3000), mode='append', partition_by=['region'])
    with_dvs(p, lambda paths: [(x, [0, 1]) for x in paths], 'u')

def case_dv_twice(p):
    """A file whose deletion vector is replaced by a later commit: the second one holds the first's rows too."""
    write_deltalake(p, rows(0, 1000), mode='append')
    with_dvs(p, lambda paths: [(paths[0], [1, 2])], 'u')
    with_dvs(p, lambda paths: [(paths[0], [1, 2, 3, 4])], 'u')

def case_column_mapping(p):
    """Column mapping as Spark writes it, which delta-rs can't: each column's name in the files is col-<uuid>, with
    its id as the Parquet field id; then a rename, which changes the logical name only."""
    os.makedirs(log_dir(p))
    cols = [('id', 'long', pa.int64()), ('region', 'string', pa.string()), ('amount', 'double', pa.float64())]
    phys = {n: f'col-{uuid.uuid4()}' for n, _, _ in cols}
    def schema(names):
        return json.dumps({'type': 'struct', 'fields': [
            {'name': names.get(n, n), 'type': t, 'nullable': True,
             'metadata': {'delta.columnMapping.id': i + 1, 'delta.columnMapping.physicalName': phys[n]}}
            for i, (n, t, _) in enumerate(cols)]})
    def meta(names):
        return {'metaData': {'id': 'cm-table', 'format': {'provider': 'parquet', 'options': {}}, 'schemaString': schema(names),
                             'partitionColumns': [], 'createdTime': 0,
                             'configuration': {'delta.columnMapping.mode': 'name', 'delta.columnMapping.maxColumnId': '3'}}}
    def add(lo, hi):
        t = rows(lo, hi)
        arrow = pa.schema([pa.field(phys[n], ty, metadata={b'PARQUET:field_id': str(i + 1).encode()}) for i, (n, _, ty) in enumerate(cols)])
        name = f'part-{uuid.uuid4()}.snappy.parquet'
        pq.write_table(pa.table([t.column(n) for n, _, _ in cols], schema=arrow), f'{p}/{name}')
        return {'add': {'path': name, 'partitionValues': {}, 'size': os.path.getsize(f'{p}/{name}'), 'modificationTime': 0,
                        'dataChange': True, 'stats': json.dumps({'numRecords': hi - lo})}}
    with open(f'{log_dir(p)}/{0:020d}.json', 'w') as o:
        for a in ({'protocol': {'minReaderVersion': 2, 'minWriterVersion': 5}}, meta({}), add(0, 500)): o.write(json.dumps(a) + '\n')
    commit(p, [add(500, 1000)])
    commit(p, [meta({'region': 'area'})])   # a rename: the files keep their names

def v2_checkpoint(p, kind):
    """The latest checkpoint rewritten as a V2 one: its adds in a sidecar, which it names. `kind`: classic keeps the
    checkpoint's own name; parquet and json give it a UUID."""
    v = DeltaTable(p).version()
    single = f'{log_dir(p)}/{v:020d}.checkpoint.parquet'
    old = pq.read_table(single)
    adds = old.filter(old['add'].is_valid()).select(['add'])
    os.makedirs(f'{log_dir(p)}/_sidecars', exist_ok=True)
    side = f'{uuid.uuid4()}.parquet'
    pq.write_table(adds, f'{log_dir(p)}/_sidecars/{side}')
    meta = [m for m in old['metaData'].to_pylist() if m][0]
    proto = {'minReaderVersion': 3, 'minWriterVersion': 7, 'readerFeatures': ['v2Checkpoint'], 'writerFeatures': ['v2Checkpoint']}
    sidecar = {'path': side, 'sizeInBytes': os.path.getsize(f'{log_dir(p)}/_sidecars/{side}'), 'modificationTime': 0}
    os.remove(single)
    lc = f'{log_dir(p)}/_last_checkpoint'
    if os.path.exists(lc): os.remove(lc)
    if kind == 'json':
        asdict = lambda x: dict(x) if isinstance(x, list) else (x or {})
        meta = {**meta, 'configuration': asdict(meta.get('configuration')),
                'format': {'provider': 'parquet', 'options': asdict((meta.get('format') or {}).get('options'))}}
        with open(f'{log_dir(p)}/{v:020d}.checkpoint.{uuid.uuid4()}.json', 'w') as o:
            for a in ({'checkpointMetadata': {'version': v}}, {'protocol': proto}, {'metaData': meta}, {'sidecar': sidecar}): o.write(json.dumps(a) + '\n')
        return
    strings = pa.list_(pa.string())
    schema = pa.schema([
        ('checkpointMetadata', pa.struct([('version', pa.int64()), ('tags', pa.map_(pa.string(), pa.string()))])),
        ('protocol', pa.struct([('minReaderVersion', pa.int32()), ('minWriterVersion', pa.int32()), ('readerFeatures', strings), ('writerFeatures', strings)])),
        ('metaData', old.schema.field('metaData').type), ('add', old.schema.field('add').type),
        ('sidecar', pa.struct([('path', pa.string()), ('sizeInBytes', pa.int64()), ('modificationTime', pa.int64()), ('tags', pa.map_(pa.string(), pa.string()))])),
    ])
    rows4 = [{'checkpointMetadata': {'version': v}}, {'protocol': proto}, {'metaData': meta}, {'sidecar': sidecar}]
    t = pa.Table.from_pylist([{n: r.get(n) for n in schema.names} for r in rows4], schema=schema)
    pq.write_table(t, single if kind == 'classic' else f'{log_dir(p)}/{v:020d}.checkpoint.{uuid.uuid4()}.parquet')

def v2_table(p, kind):
    for k in range(4): write_deltalake(p, rows(k * 100, (k + 1) * 100), mode='append')
    DeltaTable(p).create_checkpoint()
    v2_checkpoint(p, kind)
    # Written by hand from here: delta-rs may not open a table that asks for V2 checkpoints.
    _, add = mapped_file(p, {n: n for n in ('id', 'region', 'amount')}, rows(400, 500), ids=False)
    commit(p, [{'protocol': {'minReaderVersion': 3, 'minWriterVersion': 7, 'readerFeatures': ['v2Checkpoint'], 'writerFeatures': ['v2Checkpoint']}}, add])

def case_v2_classic(p): v2_table(p, 'classic')
def case_v2_uuid(p): v2_table(p, 'parquet')
def case_v2_json(p): v2_table(p, 'json')

def mapped_file(p, phys, table, folder='', values=None, ids=True):
    """A data file with each column under its physical name, and the add that names it."""
    arrow = pa.schema([pa.field(phys[f.name], f.type, metadata={b'PARQUET:field_id': str(i + 1).encode()} if ids else None) for i, f in enumerate(table.schema)])
    name = f'{folder}part-{uuid.uuid4()}.snappy.parquet'
    os.makedirs(os.path.dirname(f'{p}/{name}'), exist_ok=True)
    pq.write_table(pa.table([c.combine_chunks() for c in table.columns], schema=arrow), f'{p}/{name}')
    return name, {'add': {'path': name, 'partitionValues': values or {}, 'size': os.path.getsize(f'{p}/{name}'), 'modificationTime': 0,
                          'dataChange': True, 'stats': json.dumps({'numRecords': table.num_rows})}}

def mapped_meta(fields, partitions=()):
    """A table's metadata under column mapping: fields are (name, type, id, physical name)."""
    return {'metaData': {'id': 'cm-made', 'format': {'provider': 'parquet', 'options': {}}, 'partitionColumns': list(partitions), 'createdTime': 0,
        'schemaString': json.dumps({'type': 'struct', 'fields': [{'name': n, 'type': t, 'nullable': True,
            'metadata': {'delta.columnMapping.id': i, 'delta.columnMapping.physicalName': ph}} for n, t, i, ph in fields]}),
        'configuration': {'delta.columnMapping.mode': 'name', 'delta.columnMapping.maxColumnId': '9'}}}

def case_cm_readded(p):
    """A column dropped, then another added under its name: the old files' values are the old column's."""
    os.makedirs(log_dir(p))
    phys = {'id': 'col-id', 'v': 'col-v1'}
    old = pa.table({'id': pa.array(range(100), pa.int64()), 'v': pa.array([f'old {i}' for i in range(100)])})
    new = pa.table({'id': pa.array(range(100, 150), pa.int64()), 'v': pa.array([f'new {i}' for i in range(50)])})
    with open(f'{log_dir(p)}/{0:020d}.json', 'w') as o:
        for a in ({'protocol': {'minReaderVersion': 2, 'minWriterVersion': 5}}, mapped_meta([('id', 'long', 1, 'col-id'), ('v', 'string', 2, 'col-v1')]),
                  mapped_file(p, phys, old)[1]): o.write(json.dumps(a) + '\n')
    commit(p, [mapped_meta([('id', 'long', 1, 'col-id')])])
    commit(p, [mapped_meta([('id', 'long', 1, 'col-id'), ('v', 'string', 3, 'col-v2')])])
    commit(p, [mapped_file(p, {'id': 'col-id', 'v': 'col-v2'}, new, ids=False)[1]])

def case_cm_partitioned(p):
    """Partitioned under column mapping: the folder and the log both call the column by its physical name."""
    os.makedirs(log_dir(p))
    with open(f'{log_dir(p)}/{0:020d}.json', 'w') as o:
        for a in ({'protocol': {'minReaderVersion': 2, 'minWriterVersion': 5}},
                  mapped_meta([('id', 'long', 1, 'col-id'), ('region', 'string', 2, 'col-region')], ['region'])): o.write(json.dumps(a) + '\n')
        for r in ('north', 'south'):
            t = pa.table({'id': pa.array(range(50), pa.int64())})
            o.write(json.dumps(mapped_file(p, {'id': 'col-id'}, t, f'col-region={r}/', {'col-region': r})[1]) + '\n')

# Not in CASES: what is refused, and what delta_scan isn't asked about. python make_tables.py <folder> extra <name>
def extra_loose_partition(p):
    """The value in the log only, as delta.randomizeFilePrefixes and some writers leave it."""
    os.makedirs(log_dir(p))
    with open(f'{log_dir(p)}/{0:020d}.json', 'w') as o:
        for a in ({'protocol': {'minReaderVersion': 2, 'minWriterVersion': 5}},
                  mapped_meta([('id', 'long', 1, 'col-id'), ('region', 'string', 2, 'col-region')], ['region']),
                  mapped_file(p, {'id': 'col-id'}, pa.table({'id': pa.array(range(50), pa.int64())}), 'aB/', {'col-region': 'north'})[1]): o.write(json.dumps(a) + '\n')

def extra_unknown_feature(p):
    write_deltalake(p, rows(0, 10), mode='append')
    commit(p, [{'protocol': {'minReaderVersion': 3, 'minWriterVersion': 7, 'readerFeatures': ['deletionVectors', 'madeUpFeature'], 'writerFeatures': ['deletionVectors', 'madeUpFeature']}}])

def extra_gap(p):
    for k in range(4): write_deltalake(p, rows(k * 10, (k + 1) * 10), mode='append')
    os.remove(f'{log_dir(p)}/{2:020d}.json')

def extra_retyped(p):
    write_deltalake(p, pa.table({'x': pa.array([7, 8], pa.int32())}), mode='append')
def extra_retyped_again(p):
    write_deltalake(p, pa.table({'x': pa.array(['007', 'abc'])}), mode='overwrite', schema_mode='overwrite')

def extra_widened(p):
    """Type widening: the same column, INT in the first file and BIGINT in the table and the second."""
    write_deltalake(p, pa.table({'x': pa.array([1, 2], pa.int32())}), mode='append')
def extra_widened_again(p):
    f = ['typeWidening']
    commit(p, [{'protocol': {'minReaderVersion': 3, 'minWriterVersion': 7, 'readerFeatures': f, 'writerFeatures': f}},
               {'metaData': {'id': 'widened', 'format': {'provider': 'parquet', 'options': {}}, 'partitionColumns': [], 'createdTime': 0, 'configuration': {},
                             'schemaString': json.dumps({'type': 'struct', 'fields': [{'name': 'x', 'type': 'long', 'nullable': True, 'metadata': {}}]})}},
               mapped_file(p, {'x': 'x'}, pa.table({'x': pa.array([3000000000], pa.int64())}), ids=False)[1]])

def extra_same_names(p):
    """Two tables whose files have the same name and size, as converted Parquet folders do."""
    for t, base in (('a', 0), ('b', 1000)):
        os.makedirs(f'{p}/{t}/_delta_log')
        pq.write_table(pa.table({'x': pa.array(range(base, base + 100), pa.int64())}), f'{p}/{t}/part-0.parquet', compression='none', use_dictionary=False)
        with open(f'{p}/{t}/_delta_log/{0:020d}.json', 'w') as o:
            for a in ({'protocol': {'minReaderVersion': 1, 'minWriterVersion': 2}},
                      {'metaData': {'id': t, 'format': {'provider': 'parquet', 'options': {}}, 'partitionColumns': [], 'createdTime': 0, 'configuration': {},
                                    'schemaString': json.dumps({'type': 'struct', 'fields': [{'name': 'x', 'type': 'long', 'nullable': True, 'metadata': {}}]})}},
                      {'add': {'path': 'part-0.parquet', 'partitionValues': {}, 'size': os.path.getsize(f'{p}/{t}/part-0.parquet'), 'modificationTime': 0,
                               'dataChange': True, 'stats': json.dumps({'numRecords': 100})}}): o.write(json.dumps(a) + '\n')

def extra_iceberg(p):
    """Iceberg tables whose columns were renamed, given a name another had, and widened. Prints each step's metadata file."""
    from pyiceberg.catalog.sql import SqlCatalog
    from pyiceberg.types import LongType, StringType
    os.makedirs(p)
    cat = SqlCatalog('t', uri=f'sqlite:///{p}/catalog.db', warehouse=p)
    cat.create_namespace('n')
    made = {}
    at = lambda t: t.metadata_location.replace('file://', '')
    for name in ('renamed', 'readded', 'widened'):
        first = pa.table({'id': pa.array([1, 2], pa.int32()), 'v': pa.array(['a', 'b'])})
        t = cat.create_table(f'n.{name}', schema=first.schema, location=f'{p}/{name}')
        t.append(first)
        before = at(t)
        if name == 'renamed':
            with t.update_schema() as u: u.rename_column('v', 'w')
            t.append(pa.table({'id': pa.array([3], pa.int32()), 'w': pa.array(['c'])}))
        elif name == 'readded':
            with t.update_schema(allow_incompatible_changes=True) as u: u.delete_column('v')
            with t.update_schema() as u: u.add_column('v', StringType())
            t.append(pa.table({'id': pa.array([3], pa.int32()), 'v': pa.array(['c'])}))
        else:
            with t.update_schema() as u: u.update_column('id', field_type=LongType())
            t.append(pa.table({'id': pa.array([3000000000], pa.int64()), 'v': pa.array(['c'])}))
        made[name] = {'before': before, 'after': at(t)}
    print(json.dumps(made))

def churn(p, step):
    if step == 0: write_deltalake(p, rows(0, 1000), mode='append')
    elif step == 1: write_deltalake(p, rows(1000, 2000), mode='append')
    elif step == 2: DeltaTable(p).delete('id % 7 = 0')
    elif step == 3: write_deltalake(p, rows(2000, 3000, extra=True), mode='append', schema_mode='merge')
    elif step == 4: DeltaTable(p).optimize.compact()
    elif step == 5: DeltaTable(p).update({'region': "'west'"}, predicate='id < 500')
    elif step == 6: write_deltalake(p, rows(5000, 5100, extra=True), mode='overwrite', schema_mode='overwrite')
    else: raise SystemExit(f'no churn step {step}')
CHURN_STEPS = ['append', 'append', 'delete, rewriting files', 'append with a new column', 'optimize', 'update', 'overwrite']

CASES = {k[5:]: v for k, v in globals().items() if k.startswith('case_')}

if __name__ == '__main__':
    if len(sys.argv) > 2 and sys.argv[2] == 'churn':
        p = f'{OUT}/churn'
        if sys.argv[3] == '0': shutil.rmtree(p, ignore_errors=True)
        churn(p, int(sys.argv[3]))
        print(json.dumps({'version': DeltaTable(p).version(), 'steps': CHURN_STEPS}))
        sys.exit()
    if len(sys.argv) > 2 and sys.argv[2] == 'extra':
        name = sys.argv[3]
        p = f'{OUT}/extra_{name.removesuffix("_again")}'
        if not name.endswith('_again'): shutil.rmtree(p, ignore_errors=True)
        globals()[f'extra_{name}'](p)
        sys.exit()
    os.makedirs(OUT, exist_ok=True)
    made = {}
    for name, fn in CASES.items():
        p = f'{OUT}/{name}'
        shutil.rmtree(p, ignore_errors=True)
        try:
            fn(p); made[name] = {'made': True}
        except Exception as e:
            shutil.rmtree(p, ignore_errors=True); made[name] = {'made': False, 'why': f'{type(e).__name__}: {e}'[:300]}
    json.dump(made, open(f'{OUT}/cases.json', 'w'), indent=1)
    print(json.dumps(made, indent=1))
