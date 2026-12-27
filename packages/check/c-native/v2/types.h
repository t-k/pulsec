#pragma once
#include "../check.h"
#include "snapshot.h"

typedef uint32_t TypeId;
/* A diagnosed error can be complete. Poison always means incomplete. */
typedef enum {
  TYPE_ERROR, TYPE_POISON, TYPE_NEVER, TYPE_UNKNOWN, TYPE_VOID, TYPE_UNDEFINED, TYPE_NULL,
  TYPE_BOOLEAN, TYPE_NUMBER, TYPE_STRING, TYPE_REGEXP, TYPE_MATCH, TYPE_MATCH_GROUPS, TYPE_GROUPS, TYPE_EXCEPTION,
  TYPE_DATE, TYPE_STRINGS, TYPE_ANY, TYPE_CONSTRUCTOR, TYPE_OBJECT, TYPE_SYMBOL, TYPE_BIGINT,
  TYPE_LITERAL, TYPE_UNION, TYPE_PARAMETER, TYPE_FUNCTION, TYPE_TEMPLATE, TYPE_RECORD, TYPE_ALIAS, TYPE_DEFERRED, TYPE_ARRAY,
  TYPE_PROMISE, TYPE_CLASS, TYPE_TUPLE, TYPE_ENUM, TYPE_UNIQUE, TYPE_LIB, TYPE_INDEXED, TYPE_COLLECTION, TYPE_APPLICATION
} V2TypeKind;
typedef struct Signature Signature;
struct Signature {
  TypeId *parameters, result, overridden, this_type, parameter, constraint, second_constraint, key_parameter, predicate;
  uint32_t count, required;
  uint32_t predicate_index; /* Zero-based argument, or UINT32_MAX for this. */
  Signature *overload;
  struct V2Diag *origin;
  struct V2Diag *parameters_at;
  const char *first_name;
  bool implementation, ambient, abstract, protected_constructor, returns_this, wraps_this, generic, rest, async, generator, recursive_boolean, method;
  /* resultは本体を調べる前に置いた仮の型。本体の検査は省けない。 */
  bool speculative_result;
  /* asserts述語と、そのうち引数を対象にして型も書いたもの（`asserts x is T`）。resultはvoidになる。 */
  bool asserts, asserts_argument;
  TypeId *type_params;
  uint32_t type_count;
  TypeId receiver;
};
typedef struct Property Property;
struct Property {
  const char *name;
  TypeId type;
  Property *next;
  bool optional, readonly;
  struct V2Diag *origin;
  TypeId owner;
  bool protected_member, wraps_this, independent_signature, abstract_field, instance_method, forbids_undefined;
  TypeId write_type, projection, entry_type, exact_type;
  uint32_t name_hash;
};
typedef struct TypeMapper TypeMapper;
struct TypeMapper {
  TypeId parameter, argument;
  const TypeMapper *next;
  uint32_t arg_uid;
};
typedef struct Instantiated Instantiated;
struct Instantiated {
  TypeId source, result;
  uint32_t source_uid, result_uid;
  TypeMapper mapper;
  Instantiated *next;
  bool hit;
};
typedef struct InterfaceBase {
  TypeId type;
  struct InterfaceBase *next;
} InterfaceBase;
typedef struct {
  const char *literal, *enum_value;
  const V2AstNode *binder;
  const Instantiated *instance;
  InterfaceBase *other_bases;
  TypeId *aliasTypeArguments;
  TypeId *members, *display;
  TypeId *parameters;
  Signature *signature;
  Property *properties;
  struct V2Entry *namespace_entries;
  V2TypeKind kind;
  TypeId base, parameter, default_type, thenable, excluded, number_index, construct, asserted_type;
  bool fresh : 1, readonly : 1, inferred : 1, incomplete : 1, lazy : 1, intersection : 1, conditional : 1, all_keys : 1, array_interface : 1, trailing_rest : 1, all_spreads : 1, module_function : 1, projected_keys : 1, readonly_output : 1, optional_map : 1, predicate_refinement : 1, ground : 1;
  /* 型引数が、メソッドではない関数型の引数の位置に現れる。varianceの注釈がなくても、逆向きの代入可能性が要る。 */
  bool input_use : 1;
  enum { VAR_DEFAULT, VAR_IN, VAR_OUT, VAR_BOTH } variance : 2;
  enum { MAP_NONE, MAP_SHALLOW, MAP_DEEP } mapping : 2;
  TypeId heritage, application, closed_alias, implemented;
  uint32_t aliasSymbol;
  uint32_t aliasCount;
  uint32_t parameter_count;
  uint32_t count, optional_count;
  uint32_t uid;
} V2Type;
#if defined(__CPROVER) || defined(VERIFY_V2_SOUNDNESS_RELATE) || defined(VERIFY_V2_RELATE)
enum { NAME_BUCKETS = 1024, UNION_BUCKETS = 65536, V2_RELATION_SLOTS = 4096 };
#else
enum { NAME_BUCKETS = 1024, UNION_BUCKETS = 65536, V2_RELATION_SLOTS = 32768 };
#endif
struct NameIndex {
  uint32_t indexed;
  struct NameEntry *entries[NAME_BUCKETS];
};
struct UnionIndex {
  uint32_t indexed;
  struct UnionEntry *buckets[UNION_BUCKETS];
};
typedef struct {
  Arena *arena;
  V2Type *types;
  uint32_t count, capacity;
  struct InstancePage **instances;
  struct UnionIndex *unions;
  struct ApplicationIndex *applications;
  struct NameIndex *names;
  struct LibraryLines *library_lines;
  struct RelationEntry *relations;
  uint64_t *relations_epoch;
  uint64_t *maybe_epoch;
  struct UnionScratch *union_scratch;
  struct ConstraintMemo *constraint_memo;
  struct ConstraintMemo *argument_memo;
  Property *symbol_members;
  uint32_t *next_uid;
  bool comparison_overflow;
} TypeGraph;
typedef enum { REL_FALSE, REL_TRUE, REL_MAYBE } Relation;
typedef enum { FLOW_START, FLOW_ASSIGN, FLOW_TRUE, FLOW_FALSE, FLOW_RETURN, FLOW_THROW, FLOW_JOIN } FlowKind;
typedef struct FlowNode FlowNode;
struct FlowNode {
  FlowKind kind;
  uint32_t syntax;
  FlowNode *before, *other;
};

void v2_types_init(TypeGraph *, Arena *);
TypeId v2_type(TypeGraph *, V2Type);
void v2_index_union(TypeGraph *, TypeId);
TypeId v2_union(TypeGraph *, const TypeId *, uint32_t);
bool v2_direct_base(TypeGraph *, TypeId, TypeId, TypeId);
TypeId v2_instantiate(TypeGraph *, TypeId, TypeMapper);
bool v2_same_application(TypeGraph *, TypeId, TypeId, unsigned);
Relation v2_relate(TypeGraph *, TypeId, TypeId);
typedef struct V2ExtendedLib {
  const char *name;
  const struct V2ExtendedLib *next;
} V2ExtendedLib;
typedef struct V2Entry V2Entry;
struct V2Entry {
  const char *name;
  TypeId value, type;
  V2Entry *next;
  /* nameのハッシュ値。0は未計算。 */
  uint32_t name_hash;
  TypeId keyof_target;
  V2Entry *hash_next;
};
typedef struct {
  enum { V2_UNCHECKED, V2_CHECKING, V2_DECLARED, V2_CHECKED } state;
  V2Entry *entries;
  V2Entry **entry_buckets;
  size_t entry_count, entry_cap;
  struct Checker *checker;
  const char *decline, *global_name;
  /* 公開する型に影響しない本体の検査を、中断してよい。 */
  bool suspend;
  /* 中断した検査を再開するときの状態。残りがなければNULL。 */
  struct Checker *resume;
  /* lintで型エラーを診断した。lintは診断を出力しないので、エラー型が正しく生じたことをここに残す。 */
  bool diagnosed;
  /* 節ごとのLINT_SITE_*の和。モジュールを省けるか調べたときに作り、検査するときに使い回す。 */
  uint8_t *lint_site_mask;
  /* 制約と引数の判定のメモ。Checkerは関数ごとに複製するので、最初に使ったときに作ったものをここで共有する。 */
  struct ConstraintMemo *constraint_memo, *argument_memo;
  /* @ts-ignoreなどの指示があり、まだ読み取っていない。 */
  bool directives_pending;
  /* プロジェクトのどこかが宣言を足した、標準ライブラリのインターフェースの名前。全モジュールで同じ一覧を指す。 */
  const struct V2ExtendedLib *extended_lib;
  /* まだ反映していない相対パスのdeclare moduleの数。全モジュールで同じ計数を指す。 */
  uint32_t *pending_augmentations;
} V2Exports;
TypeId v2_check_module(Project *, size_t, V2Exports *, TypeGraph *, const V2Ast *, const V2Snapshot *);
bool v2_prepare_module(Project *, size_t, V2Exports *, TypeGraph *, const V2Ast *, const V2Snapshot *);
bool v2_lint_module_skippable(Project *, Module *, V2Exports *, const V2Ast *, const V2Snapshot *, Arena *);
bool v2_check_component(V2Exports *, const size_t *, size_t, TypeGraph *);
/* resumeのあるモジュールについて、中断した本体、型を使うlint、診断の整理を終える。 */
bool v2_finish_module(V2Exports *, TypeGraph *);
