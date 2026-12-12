module TmtLint

type predicate =
  | Any
  | PromiseLike
  | NotPromiseLike
  | Floating

let accepts (p:predicate) (promise floating:bool) : bool =
  match p with
  | Any -> true
  | PromiseLike -> promise
  | NotPromiseLike -> not promise
  | Floating -> floating

let flags (promise floating:bool) : nat =
  (if promise then 1 else 0) + (if floating then 2 else 0)

let compiled (p:predicate) (bits:nat) : bool =
  match p with
  | Any -> true
  | PromiseLike -> bits % 2 = 1
  | NotPromiseLike -> bits % 2 = 0
  | Floating -> bits >= 2

let equivalent (p:predicate) (promise floating:bool) : Lemma
  (compiled p (flags promise floating) == accepts p promise floating) =
  match p with
  | Any | PromiseLike | NotPromiseLike | Floating -> ()
