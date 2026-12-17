package native

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgproto3"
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

// startupDatabase creates only synthetic owned state in the explicitly supplied
// disposable PostgreSQL 17 instance. No runtime or backup credentials are used.
func startupDatabase(t *testing.T) (context.Context, *pgx.Conn, *pgx.Conn, string) {
	t.Helper()
	dsn := os.Getenv("KC_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("KC_TEST_POSTGRES_DSN must name a disposable PostgreSQL 17 administrator connection")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	t.Cleanup(cancel)
	admin, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { admin.Close(context.Background()) })
	name := fmt.Sprintf("admission_%d", time.Now().UnixNano())
	identifier := pgx.Identifier{name}.Sanitize()
	if _, err := admin.Exec(ctx, "CREATE ROLE "+identifier+" LOGIN"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(context.Background(), "DROP ROLE "+identifier); err != nil {
			t.Error(err)
		}
	})
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+identifier+" OWNER "+identifier); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(context.Background(), "DROP DATABASE "+identifier+" WITH (FORCE)"); err != nil {
			t.Error(err)
		}
	})
	cfg := admin.Config().Copy()
	cfg.Database = name
	locker, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { locker.Close(context.Background()) })
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close(context.Background()) })
	// Authenticate with the supplied administrator DSN, then exercise Observe
	// as the synthetic owner under both trust and password authentication.
	if _, err := conn.Exec(ctx, "SET ROLE "+identifier); err != nil {
		t.Fatal(err)
	}
	return ctx, locker, conn, "bartl-keycloak:qualification:instance:application:pvc"
}

func startupFixture(t *testing.T, ctx context.Context, conn *pgx.Conn, binding, state string) {
	t.Helper()
	comment := binding + ":established"
	version := Version
	switch state {
	case "empty":
		comment = binding
	case "foreign":
		comment = "foreign:established"
	case "initialization-started":
		comment = binding + ":initialization-started"
	case "transition":
		version = UpgradeSourceVersion
	case "transition-started":
		comment += transitionStartedSuffix
	case "incomplete":
		version = "27.0.0"
	case "restored", "restore-started", "complete", "foreign-recovery", "no-backup", "no-backup-started":
		var identity string
		if err := conn.QueryRow(ctx, "SELECT oid::text FROM pg_database WHERE datname=current_database()").Scan(&identity); err != nil {
			t.Fatal(err)
		}
		r := RecoveryRecord{
			OperationID: "operation", Phase: "Restored", Binding: binding,
			DatabaseIdentity: identity, Installation: "qualification", Instance: "instance",
			ApplicationUID: "application", PVCUID: "pvc", RepositoryID: strings.Repeat("a", 64),
			SnapshotID: strings.Repeat("b", 64), DumpSHA256: strings.Repeat("c", 64), DumpBytes: 123,
		}
		if state == "restore-started" || state == "complete" {
			r.StartupStarted = true
		}
		if state == "complete" {
			r.Phase = "Complete"
		}
		if state == "foreign-recovery" {
			r.DatabaseIdentity = "foreign"
		}
		if state == "no-backup" || state == "no-backup-started" {
			r.Phase, r.SnapshotID, r.DumpSHA256, r.DumpBytes = "NoBackup", "", "", 0
			r.InitializationStarted = state == "no-backup-started"
		}
		comment = recoveryComment(&r)
	}
	if _, err := conn.Exec(ctx, "DROP TABLE IF EXISTS migration_model"); err != nil {
		t.Fatal(err)
	}
	if state != "empty" && state != "no-backup" && state != "no-backup-started" {
		if _, err := conn.Exec(ctx, "CREATE TABLE migration_model (version text, update_time bigint)"); err != nil {
			t.Fatal(err)
		}
		if _, err := conn.Exec(ctx, "INSERT INTO migration_model VALUES ($1,1)", version); err != nil {
			t.Fatal(err)
		}
	}
	if err := setDatabaseComment(ctx, conn, comment); err != nil {
		t.Fatal(err)
	}
}

func startupComment(t *testing.T, ctx context.Context, conn *pgx.Conn) string {
	t.Helper()
	var comment string
	if err := conn.QueryRow(ctx, "SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database()").Scan(&comment); err != nil {
		t.Fatal(err)
	}
	return comment
}

func TestStartupAdmissionDuringOnlineBackup(t *testing.T) {
	for _, state := range []string{"valid", "complete", "empty", "no-backup", "no-backup-started", "restored", "transition", "foreign", "foreign-recovery", "incomplete", "initialization-started", "transition-started", "restore-started"} {
		t.Run(state, func(t *testing.T) {
			ctx, locker, conn, binding := startupDatabase(t)
			startupFixture(t, ctx, conn, binding, state)
			before := startupComment(t, ctx, locker)
			if _, err := locker.Exec(ctx, "SELECT pg_advisory_lock(748920164)"); err != nil {
				t.Fatal(err)
			}
			// This is the same session-scoped exclusion held by the online
			// backup worker, without invoking backup access or publication.
			admissionCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
			defer cancel()
			o, err := admitStartup(admissionCtx, conn, binding, startupAdmission{initial: true, bootstrap: true, operationID: "operation"})
			if state == "valid" || state == "complete" {
				if err != nil || o.Classification != "Valid" || o.Version != Version || o.Identity == "" {
					t.Fatalf("established startup blocked by online backup: %+v, %v", o, err)
				}
				var acquired bool
				if err := conn.QueryRow(ctx, "SELECT pg_try_advisory_lock(748920164)").Scan(&acquired); err != nil || acquired {
					t.Fatalf("backup exclusion was not retained: acquired=%v, %v", acquired, err)
				}
			} else if err == nil {
				t.Fatalf("non-established state admitted while exclusion held: %+v", o)
			} else if state == "empty" || state == "no-backup" || state == "restored" || state == "transition" {
				if !errors.Is(err, context.DeadlineExceeded) {
					t.Fatalf("state-changing admission did not wait for exclusion: %v", err)
				}
			}
			if after := startupComment(t, ctx, locker); after != before {
				t.Fatalf("held exclusion allowed mutation: %q -> %q", before, after)
			}
		})
	}
}

func TestStartupAdmissionStateChangingPaths(t *testing.T) {
	for _, state := range []string{"empty", "no-backup", "restored", "transition"} {
		t.Run(state, func(t *testing.T) {
			ctx, locker, conn, binding := startupDatabase(t)
			startupFixture(t, ctx, conn, binding, state)
			operationID := "operation"
			if state == "transition" {
				operationID = ExistingTransitionID
			}
			o, err := admitStartup(ctx, conn, binding, startupAdmission{initial: true, bootstrap: true, operationID: operationID})
			if err != nil {
				t.Fatal(err)
			}
			expected := map[string]string{"empty": "Absent", "no-backup": "Absent", "restored": "Restored", "transition": "Transition"}[state]
			if o.Classification != expected || o.Identity == "" {
				t.Fatalf("incorrect native admission: %+v", o)
			}
			var acquired bool
			if err := locker.QueryRow(ctx, "SELECT pg_try_advisory_lock(748920164)").Scan(&acquired); err != nil || acquired {
				t.Fatalf("state-changing admission did not retain exclusion: acquired=%v, %v", acquired, err)
			}
			if _, err := admitStartup(ctx, conn, binding, startupAdmission{initial: true, bootstrap: true, operationID: operationID}); err == nil {
				t.Fatal("retained native attempt was replayed")
			}
		})
	}
}

func TestStartupAdmissionReobservesAfterExclusion(t *testing.T) {
	for _, state := range []string{"empty", "restored", "transition"} {
		t.Run(state, func(t *testing.T) {
			ctx, locker, conn, binding := startupDatabase(t)
			startupFixture(t, ctx, conn, binding, state)
			if _, err := locker.Exec(ctx, "SELECT pg_advisory_lock(748920164)"); err != nil {
				t.Fatal(err)
			}
			result := make(chan error, 1)
			go func() {
				operationID := "operation"
				if state == "transition" {
					operationID = ExistingTransitionID
				}
				_, err := admitStartup(ctx, conn, binding, startupAdmission{initial: true, bootstrap: true, operationID: operationID})
				result <- err
			}()
			// Wait for the actual SQL lock request, not a timing assumption
			// about whether the initial observation has run.
			for {
				var waiting bool
				if err := locker.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype='advisory' AND NOT granted)", conn.PgConn().PID()).Scan(&waiting); err != nil {
					t.Fatal(err)
				}
				if waiting {
					break
				}
				select {
				case err := <-result:
					t.Fatalf("admission returned before exclusion: %v", err)
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				case <-time.After(5 * time.Millisecond):
				}
			}
			next := map[string]string{"empty": "initialization-started", "restored": "restore-started", "transition": "transition-started"}[state]
			startupFixture(t, ctx, locker, binding, next)
			retained := startupComment(t, ctx, locker)
			if _, err := locker.Exec(ctx, "SELECT pg_advisory_unlock(748920164)"); err != nil {
				t.Fatal(err)
			}
			if err := <-result; err == nil {
				t.Fatal("stale observation replayed a claimed native operation")
			}
			if after := startupComment(t, ctx, locker); after != retained {
				t.Fatal("refusal changed retained execution evidence")
			}
		})
	}
}

type startupSQLStep struct {
	query  string
	values []string
	types  []uint32
	fail   bool
}

// startupProtocol exercises the real pgx admission boundary over an owned pipe.
// It verifies sequencing and refusal without pretending to model PostgreSQL locks.
func startupProtocol(t *testing.T, steps []startupSQLStep) *pgx.Conn {
	t.Helper()
	client, server := net.Pipe()
	done := make(chan error, 1)
	go func() {
		defer server.Close()
		backend := pgproto3.NewBackend(server, server)
		if _, err := backend.ReceiveStartupMessage(); err != nil {
			done <- err
			return
		}
		backend.Send(&pgproto3.AuthenticationOk{})
		backend.Send(&pgproto3.BackendKeyData{ProcessID: 1, SecretKey: 2})
		backend.Send(&pgproto3.ParameterStatus{Name: "standard_conforming_strings", Value: "on"})
		backend.Send(&pgproto3.ParameterStatus{Name: "client_encoding", Value: "UTF8"})
		backend.Send(&pgproto3.ReadyForQuery{TxStatus: 'I'})
		if err := backend.Flush(); err != nil {
			done <- err
			return
		}
		status := byte('I')
		for _, step := range steps {
			message, err := backend.Receive()
			if err != nil {
				done <- err
				return
			}
			query, ok := message.(*pgproto3.Query)
			if !ok || !strings.Contains(query.String, step.query) {
				done <- fmt.Errorf("expected SQL containing %q, got %#v", step.query, message)
				return
			}
			if step.fail {
				backend.Send(&pgproto3.ErrorResponse{Severity: "ERROR", Code: "42501", Message: "synthetic observation denied"})
			} else {
				if len(step.values) > 0 {
					fields := make([]pgproto3.FieldDescription, len(step.values))
					values := make([][]byte, len(step.values))
					for i, value := range step.values {
						fields[i] = pgproto3.FieldDescription{Name: []byte(fmt.Sprintf("field%d", i)), DataTypeOID: step.types[i], DataTypeSize: -1}
						values[i] = []byte(value)
					}
					backend.Send(&pgproto3.RowDescription{Fields: fields})
					backend.Send(&pgproto3.DataRow{Values: values})
				}
				backend.Send(&pgproto3.CommandComplete{CommandTag: []byte("SELECT 1")})
			}
			if strings.HasPrefix(query.String, "begin") {
				status = 'T'
			}
			if query.String == "commit" || query.String == "rollback" {
				status = 'I'
			}
			backend.Send(&pgproto3.ReadyForQuery{TxStatus: status})
			if err := backend.Flush(); err != nil {
				done <- err
				return
			}
		}
		message, err := backend.Receive()
		if _, ok := message.(*pgproto3.Terminate); !ok && err == nil {
			err = fmt.Errorf("unexpected SQL after admission: %#v", message)
		}
		done <- err
	}()
	cfg, err := pgx.ParseConfig("host=127.0.0.1 user=synthetic dbname=synthetic sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	cfg.DefaultQueryExecMode = pgx.QueryExecModeSimpleProtocol
	cfg.DialFunc = func(context.Context, string, string) (net.Conn, error) { return client, nil }
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	t.Cleanup(cancel)
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		client.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		conn.Close(ctx)
		client.Close()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	return conn
}

func TestStartupAdmissionProtocol(t *testing.T) {
	const binding = "bartl-keycloak:qualification:instance:application:pvc"
	begin := startupSQLStep{query: "begin isolation level repeatable read read only"}
	commit := startupSQLStep{query: "commit"}
	observe := func(comment string, version bool) []startupSQLStep {
		steps := []startupSQLStep{
			{query: "server_version_num", values: []string{"170012"}, types: []uint32{23}},
			{query: "d.datdba=r.oid", values: []string{"t"}, types: []uint32{16}},
			{query: "shobj_description", values: []string{comment, "42"}, types: []uint32{25, 25}},
			{query: "shobj_description", values: []string{comment, "42"}, types: []uint32{25, 25}},
		}
		if comment == binding {
			steps = append(steps, startupSQLStep{query: "SELECT EXISTS (", values: []string{"f"}, types: []uint32{16}})
		}
		if version {
			steps = append(steps, startupSQLStep{query: "SELECT version FROM migration_model", values: []string{Version}, types: []uint32{25}})
		}
		return steps
	}
	t.Run("valid-without-exclusion", func(t *testing.T) {
		steps := append([]startupSQLStep{begin}, observe(binding+":established", true)...)
		steps = append(steps, commit)
		conn := startupProtocol(t, steps)
		o, err := admitStartup(context.Background(), conn, binding, startupAdmission{})
		if err != nil || o.Classification != "Valid" || o.Identity != "42" || o.Version != Version {
			t.Fatalf("ordinary native admission: %+v, %v", o, err)
		}
	})
	t.Run("reobserve-before-mutation", func(t *testing.T) {
		steps := append([]startupSQLStep{begin}, observe(binding, false)...)
		steps = append(steps, commit, startupSQLStep{query: "SELECT pg_advisory_lock(748920164)"})
		steps = append(steps, observe("foreign", false)...)
		conn := startupProtocol(t, steps)
		if _, err := admitStartup(context.Background(), conn, binding, startupAdmission{initial: true, bootstrap: true}); err == nil {
			t.Fatal("foreign state after exclusion was admitted")
		}
	})
	t.Run("failed-observation", func(t *testing.T) {
		conn := startupProtocol(t, []startupSQLStep{begin, {query: "server_version_num", fail: true}, {query: "rollback"}})
		if _, err := admitStartup(context.Background(), conn, binding, startupAdmission{initial: true, bootstrap: true}); err == nil {
			t.Fatal("failed observation admitted initialization")
		}
	})
}
