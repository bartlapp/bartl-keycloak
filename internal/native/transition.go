package native

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
)

// ExistingTransitionID names the only supported existing-data transition. Its
// execution claim remains bound to the owned database comment and controller PVC.
const ExistingTransitionID = "native-" + Version
const transitionStartedSuffix = ":" + ExistingTransitionID + "-started"
const transitionCompleteSuffix = ":" + ExistingTransitionID + "-complete"

func transitionComment(comment string) (string, bool) {
	if strings.HasSuffix(comment, transitionStartedSuffix) {
		return strings.TrimSuffix(comment, transitionStartedSuffix), true
	}
	return strings.TrimSuffix(comment, transitionCompleteSuffix), false
}

func supportedNativeVersion(version string) bool {
	return version == UpgradeSourceVersion || version == Version
}

// TransitionStarted observes retained admission, never infers success from a
// model version that an interrupted native process may already have changed.
func TransitionStarted(ctx context.Context, conn *pgx.Conn, binding string) (bool, error) {
	var comment string
	if err := conn.QueryRow(ctx, "SELECT coalesce(shobj_description(oid,'pg_database'),'') FROM pg_database WHERE datname=current_database()").Scan(&comment); err != nil {
		return false, err
	}
	_, started := transitionComment(comment)
	if started {
		return true, nil
	}
	recovery, err := ReadRecovery(ctx, conn, binding)
	return recovery != nil && recovery.Phase == "Restored" && recovery.StartupStarted, err
}

// AdmitTransition runs under the caller's native admission lock. Both restored
// and owned existing data get one attempt, using the same supported-version rule.
func AdmitTransition(ctx context.Context, conn *pgx.Conn, binding, operationID string) error {
	o, err := Observe(ctx, conn, binding)
	if err != nil {
		return err
	}
	if o.Classification != "Restored" && o.Classification != "Transition" {
		return errors.New("native transition does not match the owned target")
	}
	started, err := TransitionStarted(ctx, conn, binding)
	if err != nil {
		return err
	}
	if started {
		return errors.New("native transition already attempted; refusing replay")
	}
	version, err := nativeVersion(ctx, conn)
	if err != nil || !supportedNativeVersion(version) {
		return errors.New("native data version is unsupported; refusing mutation")
	}
	if o.Classification == "Restored" {
		recovery, err := ReadRecovery(ctx, conn, binding)
		if err != nil {
			return err
		}
		if recovery == nil || recovery.OperationID != operationID {
			return errors.New("native transition does not match the recovery operation")
		}
		recovery.StartupStarted = true
		return writeRecovery(ctx, conn, recovery)
	}
	if operationID != ExistingTransitionID || version != UpgradeSourceVersion {
		return errors.New("native transition does not match the existing-data operation")
	}
	var comment string
	if err := conn.QueryRow(ctx, "SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database()").Scan(&comment); err != nil {
		return err
	}
	base, _ := transitionComment(comment)
	return setDatabaseComment(ctx, conn, base+transitionStartedSuffix)
}

// CompleteTransition follows exclusive native readiness and a fresh intent
// check. Preserve completed recovery evidence when upgrading existing data.
func CompleteTransition(ctx context.Context, conn *pgx.Conn, binding, operationID string) error {
	o, err := Observe(ctx, conn, binding)
	if err != nil {
		return err
	}
	if o.Classification == "Restored" {
		return CompleteRecovery(ctx, conn, binding, operationID)
	}
	if o.Classification != "Transition" || operationID != ExistingTransitionID {
		return errors.New("native completion does not match an admitted transition")
	}
	var comment string
	if err := conn.QueryRow(ctx, "SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database()").Scan(&comment); err != nil {
		return err
	}
	base, started := transitionComment(comment)
	version, err := nativeVersion(ctx, conn)
	if err != nil {
		return err
	}
	if !started || version != Version {
		return errors.New("native transition has not reached the admitted target version")
	}
	return setDatabaseComment(ctx, conn, base+transitionCompleteSuffix)
}
