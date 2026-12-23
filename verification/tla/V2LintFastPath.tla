---- MODULE V2LintFastPath ----
(* c-native/v2/lint.hが、報告に要らない文と引数の検査を省いても、すべてを検査したときと同じ報告になることを確かめる。
   本体はN個の文の列で、変数の型は「値」「Promise」「どちらか」の3つに抽象化する。すべての列をInitで選ぶ。
     decl    変数を宣言して初期化する
     narrow  if (型が違う) return; の形で変数を絞り込む
     call    式文の呼び出し。報告し得る場所はここだけ。retは戻り値の種類、nestedは引数の中に放置されたPromiseがあること
   省く側は、名前だけから計画を立て、呼び出し先のシグネチャで決まらない文があれば、引数の名前も生かして計画し直す。
   計画し直すときは、前の回で書き換えた変数の型を元に戻してから始める。
   繰り返し、クロージャ、名前の遮蔽とハッシュの衝突、await、罠（省いた宣言の名前を引いたら全体を捨てる二重の守り）は
   モデルに入れていない。どれもpackages/lint/test/v2-lint.test.mtsで確かめる。
   Guard*を1つだけ外した設定（V2LintFastPathUnsafe*.cfg）では、必ずSoundが破れる。 *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  N,             \* 文の数
  GuardNested,   \* 引数の中に場所があれば省かない
  GuardArray,    \* Promise<void>[]を安全な戻り値とみなさない
  GuardGeneric,  \* 型引数の戻り値を安全とみなさない
  GuardNever,    \* neverを返す呼び出しを安全とみなさない
  GuardAssert,   \* assertsの引数が後で引かれるなら省かない
  GuardReplan,   \* 引数の名前に効く文を省いたかもしれなければ、その場で引数を検査せずに計画し直す
  GuardRestore   \* 計画し直す前に、変数の型を本体に入る前の値へ戻す

Vars == {"x", "y"}
Types == {"value", "promise", "either"}
Narrow == {"value", "promise"}
Rets == {"void", "promise", "array", "generic", "never", "asserts"}

Stmts ==
  [k : {"decl"}, v : Vars, t : Types] \cup
  [k : {"narrow"}, v : Vars, t : Narrow] \cup
  [k : {"call"}, v : Vars, t : Narrow, ret : Rets, nested : BOOLEAN]

(* tは、narrowとassertsが絞り込む先。ほかの呼び出しでは意味がないので、1つにそろえて状態を減らす。 *)
Bodies == [1..N -> {s \in Stmts : s.k = "call" /\ s.ret # "asserts" => s.t = "value"}]

Floats(type) == type \in {"promise", "either"}
Unsettled(s, env) ==
  \/ s.ret \in {"promise", "array"}
  \/ s.ret = "generic" /\ Floats(env[s.v])

(* 1つの文を普通に検査した結果。neverの後は到達しないので何も報告しない。 *)
Reports(i, s, env) ==
  IF s.k # "call" THEN {}
  ELSE (IF s.nested THEN {<<i, "nested">>} ELSE {}) \cup (IF Unsettled(s, env) THEN {<<i, "call">>} ELSE {})
After(s, env) ==
  IF s.k \in {"decl", "narrow"} \/ s.ret = "asserts" THEN [env EXCEPT ![s.v] = s.t] ELSE env
Ends(s) == s.k = "call" /\ s.ret = "never"

RECURSIVE Full(_, _, _)
Full(body, i, env) ==
  IF i > N THEN {}
  ELSE Reports(i, body[i], env) \cup (IF Ends(body[i]) THEN {} ELSE Full(body, i + 1, After(body[i], env)))

VARIABLES body, whole, pc, env, reports, retry, done
vars == <<body, whole, pc, env, reports, retry, done>>

Start == [v \in Vars |-> "either"]

(* 丸ごと検査する文に出る名前だけが生きている。宣言と絞り込みは、生きている名前に効くときだけ検査する。 *)
Live == {body[i].v : i \in whole}

(* 呼び出し先のシグネチャだけで、放置されたPromiseではないと言えるか。 *)
Settled(s) ==
  /\ s.ret # "promise"
  /\ GuardArray => s.ret # "array"
  /\ GuardGeneric => s.ret # "generic"
  /\ GuardNever => s.ret # "never"
  /\ (GuardAssert /\ s.ret = "asserts") => s.v \notin Live

Init ==
  /\ body \in Bodies
  /\ whole = {i \in 1..N : body[i].k = "call" /\ body[i].nested /\ GuardNested}
  /\ pc = 1 /\ env = Start /\ reports = {} /\ retry = FALSE /\ done = FALSE

Skip == pc' = pc + 1 /\ UNCHANGED <<body, whole, env, reports, retry, done>>
Check(s) ==
  /\ reports' = reports \cup Reports(pc, s, env)
  /\ env' = After(s, env)
  /\ pc' = IF Ends(s) THEN N + 1 ELSE pc + 1

Step ==
  /\ ~done /\ pc <= N
  /\ LET s == body[pc] IN
     IF s.k # "call" THEN
       IF s.v \in Live THEN Check(s) /\ UNCHANGED <<body, whole, retry, done>> ELSE Skip
     ELSE IF pc \in whole THEN Check(s) /\ UNCHANGED <<body, whole, retry, done>>
     ELSE IF Settled(s) THEN Skip
     ELSE IF s.v \in Live \/ ~GuardReplan THEN Check(s) /\ UNCHANGED <<body, whole, retry, done>>
     ELSE
       /\ whole' = whole \cup {pc} /\ retry' = TRUE /\ pc' = pc + 1
       /\ UNCHANGED <<body, env, reports, done>>

Finish ==
  /\ ~done /\ pc > N
  /\ IF retry
     THEN pc' = 1 /\ env' = (IF GuardRestore THEN Start ELSE env) /\ reports' = {} /\ retry' = FALSE /\ UNCHANGED <<body, whole, done>>
     ELSE done' = TRUE /\ UNCHANGED <<body, whole, pc, env, reports, retry>>

Next == Step \/ Finish \/ (done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

(* 省いた検査の結果を使うときは、すべてを検査した結果と一致する。 *)
Sound == done => reports = Full(body, 1, Start)
(* 計画し直すたびに丸ごと検査する文が増えるので、必ず終わる。 *)
Terminates == <>done
====
