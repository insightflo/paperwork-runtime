// Portions adapted from get-bb/bb (packages/domain/src/thread-lifecycle.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
//! Pure mirror of `HEARTBEAT_RUN_LIFECYCLE`
//! (packages/shared/src/lifecycle/heartbeat-run-lifecycle.ts). No I/O, no allocation beyond the
//! returned effect list; written as straight-line `match` tables so each arm is a theorem target.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HeartbeatRunStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    TimedOut,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HeartbeatRunMove {
    ClaimStart,
    RunSucceed,
    RunFail,
    RunCancel,
    RunTimeout,
    ReaperOrphanFail,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Predicate {
    NotTerminal,
    HasClaimLease,
    WithinDeadline,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    TerminalAbsorbed,
    IllegalMove,
    PredicateFailed(Predicate),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effect {
    PublishLiveEvent(HeartbeatRunStatus),
    RequeueWakeup,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct State {
    pub status: HeartbeatRunStatus,
    pub has_claim_lease: bool,
    pub within_deadline: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Transition {
    pub next_state: State,
    pub effects: Vec<Effect>,
    pub refusal: Option<Refusal>,
}

pub const ALL_STATUSES: [HeartbeatRunStatus; 6] = [
    HeartbeatRunStatus::Queued,
    HeartbeatRunStatus::Running,
    HeartbeatRunStatus::Succeeded,
    HeartbeatRunStatus::Failed,
    HeartbeatRunStatus::Cancelled,
    HeartbeatRunStatus::TimedOut,
];

pub const ALL_MOVES: [HeartbeatRunMove; 6] = [
    HeartbeatRunMove::ClaimStart,
    HeartbeatRunMove::RunSucceed,
    HeartbeatRunMove::RunFail,
    HeartbeatRunMove::RunCancel,
    HeartbeatRunMove::RunTimeout,
    HeartbeatRunMove::ReaperOrphanFail,
];

/// Terminal states have empty transition rows (strict absorption).
pub fn is_terminal(status: HeartbeatRunStatus) -> bool {
    matches!(
        status,
        HeartbeatRunStatus::Succeeded
            | HeartbeatRunStatus::Failed
            | HeartbeatRunStatus::Cancelled
            | HeartbeatRunStatus::TimedOut
    )
}

/// `HEARTBEAT_RUN_LIFECYCLE[status][move]`; `None` is an absent edge.
pub fn next_heartbeat_run_status(
    status: HeartbeatRunStatus,
    mv: HeartbeatRunMove,
) -> Option<HeartbeatRunStatus> {
    use HeartbeatRunMove as M;
    use HeartbeatRunStatus as S;
    match (status, mv) {
        (S::Queued, M::ClaimStart) => Some(S::Running),
        (S::Queued, M::RunFail) | (S::Queued, M::ReaperOrphanFail) => Some(S::Failed),
        (S::Queued, M::RunCancel) => Some(S::Cancelled),
        (S::Queued, M::RunTimeout) => Some(S::TimedOut),
        (S::Running, M::RunSucceed) => Some(S::Succeeded),
        (S::Running, M::RunFail) | (S::Running, M::ReaperOrphanFail) => Some(S::Failed),
        (S::Running, M::RunCancel) => Some(S::Cancelled),
        (S::Running, M::RunTimeout) => Some(S::TimedOut),
        _ => None,
    }
}

/// Mirrors `transitionHeartbeatRun`: refusals leave the state untouched and emit no effects.
pub fn transition(state: State, mv: HeartbeatRunMove) -> Transition {
    let refuse = |refusal| Transition { next_state: state, effects: Vec::new(), refusal: Some(refusal) };
    if is_terminal(state.status) {
        return refuse(Refusal::TerminalAbsorbed);
    }
    let Some(target) = next_heartbeat_run_status(state.status, mv) else {
        return refuse(Refusal::IllegalMove);
    };
    if mv == HeartbeatRunMove::ClaimStart {
        if !state.has_claim_lease {
            return refuse(Refusal::PredicateFailed(Predicate::HasClaimLease));
        }
        if !state.within_deadline {
            return refuse(Refusal::PredicateFailed(Predicate::WithinDeadline));
        }
    }
    let mut effects = vec![Effect::PublishLiveEvent(target)];
    if mv == HeartbeatRunMove::ReaperOrphanFail {
        effects.push(Effect::RequeueWakeup);
    }
    Transition { next_state: State { status: target, ..state }, effects, refusal: None }
}

#[cfg(test)]
mod tests {
    use super::*;
    use HeartbeatRunMove as M;
    use HeartbeatRunStatus as S;

    fn st(status: S) -> State {
        State { status, has_claim_lease: true, within_deadline: true }
    }

    #[test]
    fn terminal_states_absorb_every_move() {
        for status in ALL_STATUSES.into_iter().filter(|s| is_terminal(*s)) {
            for mv in ALL_MOVES {
                assert_eq!(next_heartbeat_run_status(status, mv), None);
                let t = transition(st(status), mv);
                assert_eq!(t.refusal, Some(Refusal::TerminalAbsorbed));
                assert_eq!(t.next_state, st(status));
                assert!(t.effects.is_empty());
            }
        }
    }

    #[test]
    fn exactly_queued_and_running_are_active() {
        let active: Vec<_> = ALL_STATUSES.into_iter().filter(|s| !is_terminal(*s)).collect();
        assert_eq!(active, vec![S::Queued, S::Running]);
    }

    #[test]
    fn legal_moves_match_the_typescript_table() {
        let legal = [
            (S::Queued, M::ClaimStart, S::Running),
            (S::Queued, M::RunFail, S::Failed),
            (S::Queued, M::RunCancel, S::Cancelled),
            (S::Queued, M::RunTimeout, S::TimedOut),
            (S::Queued, M::ReaperOrphanFail, S::Failed),
            (S::Running, M::RunSucceed, S::Succeeded),
            (S::Running, M::RunFail, S::Failed),
            (S::Running, M::RunCancel, S::Cancelled),
            (S::Running, M::RunTimeout, S::TimedOut),
            (S::Running, M::ReaperOrphanFail, S::Failed),
        ];
        for (from, mv, to) in legal {
            let t = transition(st(from), mv);
            assert_eq!(t.refusal, None);
            assert_eq!(t.next_state.status, to);
            assert_eq!(t.effects[0], Effect::PublishLiveEvent(to));
        }
    }

    #[test]
    fn every_other_pair_is_illegal() {
        let illegal = [(S::Queued, M::RunSucceed), (S::Running, M::ClaimStart)];
        for (from, mv) in illegal {
            assert_eq!(transition(st(from), mv).refusal, Some(Refusal::IllegalMove));
        }
        let legal_count = ALL_STATUSES
            .into_iter()
            .flat_map(|s| ALL_MOVES.into_iter().map(move |m| (s, m)))
            .filter(|(s, m)| next_heartbeat_run_status(*s, *m).is_some())
            .count();
        assert_eq!(legal_count, 10);
    }

    #[test]
    fn claim_start_checks_lease_and_deadline() {
        let no_lease = State { has_claim_lease: false, ..st(S::Queued) };
        assert_eq!(
            transition(no_lease, M::ClaimStart).refusal,
            Some(Refusal::PredicateFailed(Predicate::HasClaimLease))
        );
        let late = State { within_deadline: false, ..st(S::Queued) };
        assert_eq!(
            transition(late, M::ClaimStart).refusal,
            Some(Refusal::PredicateFailed(Predicate::WithinDeadline))
        );
    }

    #[test]
    fn only_orphan_reaping_requeues_a_wakeup() {
        let reaped = transition(st(S::Running), M::ReaperOrphanFail);
        assert_eq!(reaped.effects, vec![Effect::PublishLiveEvent(S::Failed), Effect::RequeueWakeup]);
        assert_eq!(transition(st(S::Running), M::RunFail).effects, vec![Effect::PublishLiveEvent(S::Failed)]);
    }
}
