from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, Response, status

from app.budget import categories as cat_service
from app.budget import closeout as closeout_service
from app.budget import engine as budget_engine
from app.budget import planner as plan_service
from app.budget.schemas import (
    AnnualPlanResponse,
    AssignmentPutRequest,
    AutofillRequest,
    BudgetCycleResponse,
    CardReserveAssignRequest,
    CategoryCreate,
    CategoryGroupCreate,
    CategoryGroupPatch,
    CategoryGroupResponse,
    CategoryPatch,
    CategoryResponse,
    EnvelopeMoveRequest,
    IncomeStreamCreate,
    IncomeStreamResponse,
    PayeeRuleCreate,
    PayeeRuleResponse,
    PlanCellUpdateRequest,
    SweepRequest,
)
from app.db import get_db

router = APIRouter(tags=["budget"])


# --- Category Groups & Categories ---
@router.get("/category-groups", response_model=list[CategoryGroupResponse])
def get_category_groups(
    conn: sqlite3.Connection = Depends(get_db),
) -> list[CategoryGroupResponse]:
    return cat_service.list_category_groups(conn)


@router.post(
    "/category-groups",
    response_model=CategoryGroupResponse,
    status_code=status.HTTP_201_CREATED,
)
def post_category_group(
    payload: CategoryGroupCreate,
    conn: sqlite3.Connection = Depends(get_db),
) -> CategoryGroupResponse:
    return cat_service.create_category_group(conn, payload)


@router.patch("/category-groups/{group_id}", response_model=CategoryGroupResponse)
def patch_category_group(
    group_id: int,
    payload: CategoryGroupPatch,
    conn: sqlite3.Connection = Depends(get_db),
) -> CategoryGroupResponse:
    return cat_service.patch_category_group(conn, group_id, payload)


@router.delete("/category-groups/{group_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_category_group(
    group_id: int,
    conn: sqlite3.Connection = Depends(get_db),
) -> Response:
    cat_service.delete_category_group(conn, group_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/categories", response_model=list[CategoryResponse])
def get_categories(
    conn: sqlite3.Connection = Depends(get_db),
) -> list[CategoryResponse]:
    return cat_service.list_categories(conn)


@router.post(
    "/categories",
    response_model=CategoryResponse,
    status_code=status.HTTP_201_CREATED,
)
def post_category(
    payload: CategoryCreate,
    conn: sqlite3.Connection = Depends(get_db),
) -> CategoryResponse:
    return cat_service.create_category(conn, payload)


@router.patch("/categories/{category_id}", response_model=CategoryResponse)
def patch_category(
    category_id: int,
    payload: CategoryPatch,
    conn: sqlite3.Connection = Depends(get_db),
) -> CategoryResponse:
    return cat_service.patch_category(conn, category_id, payload)


@router.delete("/categories/{category_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_category(
    category_id: int,
    conn: sqlite3.Connection = Depends(get_db),
) -> Response:
    cat_service.delete_category(conn, category_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --- Income Streams ---
@router.get("/income-streams", response_model=list[IncomeStreamResponse])
def get_income_streams(
    conn: sqlite3.Connection = Depends(get_db),
) -> list[IncomeStreamResponse]:
    return cat_service.list_income_streams(conn)


@router.post(
    "/income-streams",
    response_model=IncomeStreamResponse,
    status_code=status.HTTP_201_CREATED,
)
def post_income_stream(
    payload: IncomeStreamCreate,
    conn: sqlite3.Connection = Depends(get_db),
) -> IncomeStreamResponse:
    return cat_service.create_income_stream(conn, payload)


# --- Payee Auto-Categorization Rules ---
@router.get("/payee-rules", response_model=list[PayeeRuleResponse])
def get_payee_rules(
    conn: sqlite3.Connection = Depends(get_db),
) -> list[PayeeRuleResponse]:
    return cat_service.list_payee_rules(conn)


@router.post(
    "/payee-rules",
    response_model=PayeeRuleResponse,
    status_code=status.HTTP_201_CREATED,
)
def post_payee_rule(
    payload: PayeeRuleCreate,
    conn: sqlite3.Connection = Depends(get_db),
) -> PayeeRuleResponse:
    return cat_service.create_payee_rule(conn, payload)


@router.delete("/payee-rules/{rule_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_payee_rule(
    rule_id: int,
    conn: sqlite3.Connection = Depends(get_db),
) -> Response:
    cat_service.delete_payee_rule(conn, rule_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --- Active Cycle ZBB Workspace ---
@router.get("/budget/{cycle_key}", response_model=BudgetCycleResponse)
def get_budget_cycle(
    cycle_key: str,
    conn: sqlite3.Connection = Depends(get_db),
) -> BudgetCycleResponse:
    return budget_engine.compute_budget_cycle(conn, cycle_key)


@router.put(
    "/budget/{cycle_key}/assignments/{category_id}",
    response_model=BudgetCycleResponse,
)
def put_category_assignment(
    cycle_key: str,
    category_id: int,
    payload: AssignmentPutRequest,
    conn: sqlite3.Connection = Depends(get_db),
) -> BudgetCycleResponse:
    return budget_engine.set_category_assignment(conn, cycle_key, category_id, payload.assigned_cents)


@router.put(
    "/budget/{cycle_key}/card-reserves/{account_id}",
    response_model=BudgetCycleResponse,
)
def put_card_reserve_assignment(
    cycle_key: str,
    account_id: int,
    payload: CardReserveAssignRequest,
    conn: sqlite3.Connection = Depends(get_db),
) -> BudgetCycleResponse:
    return budget_engine.set_card_reserve_assignment(
        conn, cycle_key, account_id, payload.assigned_cents
    )


@router.post("/budget/{cycle_key}/move", response_model=BudgetCycleResponse)
def post_envelope_move(
    cycle_key: str,
    payload: EnvelopeMoveRequest,
    conn: sqlite3.Connection = Depends(get_db),
) -> BudgetCycleResponse:
    return budget_engine.move_between_envelopes(conn, cycle_key, payload)


@router.post("/budget/{cycle_key}/autofill", response_model=BudgetCycleResponse)
def post_autofill(
    cycle_key: str,
    payload: AutofillRequest,
    conn: sqlite3.Connection = Depends(get_db),
) -> BudgetCycleResponse:
    return budget_engine.autofill_cycle(conn, cycle_key, payload)


@router.post("/budget/{cycle_key}/fund-from-plan", response_model=BudgetCycleResponse)
def post_fund_from_plan(
    cycle_key: str,
    conn: sqlite3.Connection = Depends(get_db),
) -> BudgetCycleResponse:
    return plan_service.fund_cycle_from_plan(conn, cycle_key)


@router.post("/budget/{cycle_key}/clear", response_model=BudgetCycleResponse)
def post_clear_assignments(
    cycle_key: str,
    conn: sqlite3.Connection = Depends(get_db),
) -> BudgetCycleResponse:
    return budget_engine.clear_cycle_assignments(conn, cycle_key)


@router.post("/budget/{cycle_key}/sweep", response_model=BudgetCycleResponse)
def post_sweep_leftovers(
    cycle_key: str,
    payload: SweepRequest,
    conn: sqlite3.Connection = Depends(get_db),
) -> BudgetCycleResponse:
    return closeout_service.sweep_cycle_leftovers(conn, cycle_key, payload)


# --- 12-Cycle Annual Plan ---
@router.get("/plan/{year}", response_model=AnnualPlanResponse)
def get_annual_plan(
    year: int,
    conn: sqlite3.Connection = Depends(get_db),
) -> AnnualPlanResponse:
    return plan_service.get_annual_plan(conn, year)


@router.put("/plan/cells", response_model=AnnualPlanResponse)
def put_plan_cell(
    payload: PlanCellUpdateRequest,
    conn: sqlite3.Connection = Depends(get_db),
) -> AnnualPlanResponse:
    return plan_service.update_plan_cell(conn, payload)
