package native

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestNativeStartupObservation(t *testing.T) {
	dsn := os.Getenv("KC_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("KC_TEST_POSTGRES_DSN must name a disposable PostgreSQL 17 administrator connection")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	admin, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(context.Background())
	name := fmt.Sprintf("observation_%d", time.Now().UnixNano())
	identifier := pgx.Identifier{name}.Sanitize()
	if _, err := admin.Exec(ctx, "CREATE ROLE "+identifier+" LOGIN"); err != nil {
		t.Fatal(err)
	}
	defer admin.Exec(context.Background(), "DROP ROLE "+identifier)
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+identifier+" OWNER "+identifier); err != nil {
		t.Fatal(err)
	}
	defer admin.Exec(context.Background(), "DROP DATABASE "+identifier+" WITH (FORCE)")
	cfg := admin.Config().Copy()
	cfg.Database = name
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if _, err := conn.Exec(ctx, "SET ROLE "+identifier); err != nil {
		t.Fatal(err)
	}
	const binding = "bartl-keycloak:qualification:instance:application:pvc"
	if _, err := conn.Exec(ctx, "COMMENT ON DATABASE "+identifier+" IS '"+binding+":initialization-started'"); err != nil {
		t.Fatal(err)
	}
	// Native initialization creates migration_model before update_time. The
	// retained execution claim, not queries into that unfinished table, controls admission.
	if _, err := conn.Exec(ctx, "CREATE TABLE migration_model (version text)"); err != nil {
		t.Fatal(err)
	}
	observed, err := Observe(ctx, conn, binding)
	if err != nil || observed.Classification != "Unverified" || observed.Reason != "NativeInitializationAdmitted" {
		t.Fatalf("admitted initialization must not query unfinished native schema: %+v, %v", observed, err)
	}
	// New targets reconstruct application data, never adopt old coordinator records.
	if _, err := conn.Exec(ctx, "ALTER TABLE migration_model ADD COLUMN update_time bigint; INSERT INTO migration_model VALUES ('"+Version+"',1)"); err != nil {
		t.Fatal(err)
	}
	for _, version := range []string{UpgradeSourceVersion, Version} {
		t.Run("legacy-"+version, func(t *testing.T) {
			if _, err := conn.Exec(ctx, "UPDATE migration_model SET version=$1", version); err != nil {
				t.Fatal(err)
			}
			legacy := struct {
				RecoveryRecord
				SchemaFingerprint string `json:"schemaFingerprint"`
			}{
				RecoveryRecord: RecoveryRecord{
					OperationID: "operation", Phase: "Complete", Binding: binding,
					DatabaseIdentity: observed.Identity, Installation: "qualification", Instance: "instance",
					ApplicationUID: "application", PVCUID: "pvc", RepositoryID: strings.Repeat("a", 64),
					SnapshotID: strings.Repeat("b", 64), DumpSHA256: strings.Repeat("c", 64), DumpBytes: 123,
				},
				SchemaFingerprint: strings.Repeat("d", 32),
			}
			payload, err := json.Marshal(legacy)
			if err != nil {
				t.Fatal(err)
			}
			if err := setDatabaseComment(ctx, conn, binding+":recovery:"+string(payload)); err != nil {
				t.Fatal(err)
			}
			if _, err := Observe(ctx, conn, binding); err == nil {
				t.Fatal("historical coordinator state must not be adopted")
			}
			var retained string
			if err := conn.QueryRow(ctx, "SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database()").Scan(&retained); err != nil {
				t.Fatal(err)
			}
			if retained != binding+":recovery:"+string(payload) {
				t.Fatal("refusal mutated historical coordinator state")
			}
		})
	}
	for _, path := range []string{"existing", "restored", "existing-after-recovery"} {
		t.Run("transition-"+path, func(t *testing.T) {
			record := RecoveryRecord{
				OperationID: "operation", Phase: "Restored", Binding: binding,
				DatabaseIdentity: observed.Identity, Installation: "qualification", Instance: "instance",
				ApplicationUID: "application", PVCUID: "pvc", RepositoryID: strings.Repeat("a", 64),
				SnapshotID: strings.Repeat("b", 64), DumpSHA256: strings.Repeat("c", 64), DumpBytes: 123,
			}
			operationID, classification := ExistingTransitionID, "Transition"
			base := binding + ":established"
			if path == "restored" {
				operationID, classification = record.OperationID, "Restored"
				base = recoveryComment(&record)
			}
			if path == "existing-after-recovery" {
				record.Phase, record.StartupStarted = "Complete", true
				base = recoveryComment(&record)
			}
			reset := func(version string) {
				t.Helper()
				if err := setDatabaseComment(ctx, conn, base); err != nil {
					t.Fatal(err)
				}
				if _, err := conn.Exec(ctx, "UPDATE migration_model SET version=$1", version); err != nil {
					t.Fatal(err)
				}
			}
			retainedComment := func() string {
				t.Helper()
				var comment string
				if err := conn.QueryRow(ctx, "SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database()").Scan(&comment); err != nil {
					t.Fatal(err)
				}
				return comment
			}
			for _, version := range []string{"26.6.0", "26.6.3", "27.0.0"} {
				reset(version)
				if err := AdmitTransition(ctx, conn, binding, operationID); err == nil {
					t.Fatalf("unsupported data %s admitted", version)
				}
				if retainedComment() != base {
					t.Fatal("unsupported transition mutated its execution evidence")
				}
			}
			reset(UpgradeSourceVersion)
			result, err := Observe(ctx, conn, binding)
			if err != nil || result.Classification != classification {
				t.Fatalf("supported source must require exclusive transition, not Valid: %+v, %v", result, err)
			}
			if err := AdmitTransition(ctx, conn, binding, "foreign"); err == nil || retainedComment() != base {
				t.Fatal("foreign operation admitted or mutated the target")
			}
			if err := AdmitTransition(ctx, conn, binding, operationID); err != nil {
				t.Fatal(err)
			}
			claim := retainedComment()
			if err := CompleteTransition(ctx, conn, binding, operationID); err == nil {
				t.Fatal("source version cannot establish completed transition")
			}
			// A migration may change migration_model before being interrupted.
			// Even target-version data must not bypass its retained attempt.
			if _, err := conn.Exec(ctx, "UPDATE migration_model SET version=$1", Version); err != nil {
				t.Fatal(err)
			}
			result, err = Observe(ctx, conn, binding)
			if err != nil || result.Classification != classification {
				t.Fatalf("uncertain transition became ordinary Valid state: %+v, %v", result, err)
			}
			if err := AdmitTransition(ctx, conn, binding, operationID); err == nil || retainedComment() != claim {
				t.Fatal("interrupted transition replayed or changed its claim")
			}
			if err := CompleteTransition(ctx, conn, binding, "foreign"); err == nil {
				t.Fatal("foreign completion admitted")
			}
			if err := CompleteTransition(ctx, conn, binding, operationID); err != nil {
				t.Fatal(err)
			}
			result, err = Observe(ctx, conn, binding)
			if err != nil || result.Classification != "Valid" {
				t.Fatalf("native completion did not establish normal restart: %+v, %v", result, err)
			}
			if path == "existing-after-recovery" {
				retained, err := ReadRecovery(ctx, conn, binding)
				if err != nil || retained == nil || *retained != record {
					t.Fatalf("existing transition lost completed recovery evidence: %+v, %v", retained, err)
				}
			}
			complete := retainedComment()
			if err := AdmitTransition(ctx, conn, binding, operationID); err == nil || retainedComment() != complete {
				t.Fatal("same-version state must use ordinary startup without a new transition")
			}
			if path == "restored" {
				reset(Version)
				if err := AdmitTransition(ctx, conn, binding, operationID); err != nil {
					t.Fatalf("same-version restore must retain exclusive startup: %v", err)
				}
				if err := CompleteTransition(ctx, conn, binding, operationID); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
	if err := setDatabaseComment(ctx, conn, "foreign"+transitionStartedSuffix); err != nil {
		t.Fatal(err)
	}
	if _, err := Observe(ctx, conn, binding); err == nil {
		t.Fatal("transition claim bypassed foreign database binding")
	}
	failed, cancelFailed := context.WithCancel(ctx)
	cancelFailed()
	if result, err := Observe(failed, conn, binding); err == nil || result.Classification == "Absent" {
		t.Fatalf("failed observation must not establish absence: %+v, %v", result, err)
	}
}
