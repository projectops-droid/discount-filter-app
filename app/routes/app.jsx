// app/routes/app.discount.filter.jsx
//
// Admin UI page with a single button that loops through ALL products
// in the store (paginated), calculates a discount_percentage from
// compare_at_price vs price, and writes it to a metafield
// (namespace: "custom", key: "discount_percentage") for every eligible product.

import { useCallback } from "react";
import { useLoaderData, useFetcher } from "react-router";
import { authenticate } from "../shopify.server";

// ---- Loader: just show a count of products for context ----
export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);

  const response = await admin.graphql(
    `#graphql
    query getProductCount {
      productsCount {
        count
      }
    }`
  );

  const data = await response.json();
  return { productCount: data.data?.productsCount?.count ?? null };
};

// ---- Helper: fetch ALL products via cursor pagination ----
async function fetchAllProducts(admin) {
  let products = [];
  let hasNextPage = true;
  let cursor = null;

  while (hasNextPage) {
    const response = await admin.graphql(
      `#graphql
      query getProducts($cursor: String) {
        products(first: 100, after: $cursor) {
          edges {
            cursor
            node {
              id
              variants(first: 1) {
                edges {
                  node {
                    price
                    compareAtPrice
                  }
                }
              }
            }
          }
          pageInfo {
            hasNextPage
          }
        }
      }`,
      { variables: { cursor } }
    );

    const data = await response.json();

    if (data.errors) {
      console.error("[discount-filter] GraphQL errors in getProducts:", JSON.stringify(data.errors, null, 2));
    }

    const edges = data.data.products.edges;

    products = products.concat(edges.map((e) => e.node));
    hasNextPage = data.data.products.pageInfo.hasNextPage;
    cursor = edges.length > 0 ? edges[edges.length - 1].cursor : null;
  }

  console.log(`[discount-filter] Fetched ${products.length} products total`);
  console.log(
    "[discount-filter] Sample product variant data:",
    JSON.stringify(products.slice(0, 3), null, 2)
  );

  return products;
}

// ---- Helper: write metafields in batches of 25 (API limit per call) ----
async function setMetafieldsInBatches(admin, metafields) {
  const batchSize = 25;
  let updatedCount = 0;
  const userErrors = [];

  for (let i = 0; i < metafields.length; i += batchSize) {
    const batch = metafields.slice(i, i + batchSize);

    console.log(
      `[discount-filter] Sending batch ${i / batchSize + 1} (${batch.length} metafields):`,
      JSON.stringify(batch, null, 2)
    );

    const response = await admin.graphql(
      `#graphql
      mutation setDiscountMetafields($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          metafields {
            id
            namespace
            key
            value
          }
          userErrors {
            field
            message
          }
        }
      }`,
      { variables: { metafields: batch } }
    );

    const data = await response.json();

    console.log(
      `[discount-filter] Response for batch ${i / batchSize + 1}:`,
      JSON.stringify(data, null, 2)
    );

    if (data.errors) {
      console.error(
        `[discount-filter] GraphQL top-level errors in batch ${i / batchSize + 1}:`,
        JSON.stringify(data.errors, null, 2)
      );
      userErrors.push(
        ...data.errors.map((e) => ({ field: null, message: e.message }))
      );
    }

    updatedCount += data.data?.metafieldsSet?.metafields?.length || 0;
    if (data.data?.metafieldsSet?.userErrors?.length) {
      userErrors.push(...data.data.metafieldsSet.userErrors);
    }
  }

  return { updatedCount, userErrors };
}

// ---- Action: loop through ALL products and fill the metafield ----
export const action = async ({ request }) => {
  const { admin } = await authenticate.admin(request);

  try {
    const allProducts = await fetchAllProducts(admin);

    const metafields = [];
    let skippedCount = 0;

    for (const product of allProducts) {
      const variant = product.variants.edges[0]?.node;
      const price = variant ? parseFloat(variant.price) : null;
      const compareAtPrice = variant?.compareAtPrice
        ? parseFloat(variant.compareAtPrice)
        : null;

      if (compareAtPrice && price && compareAtPrice > price) {
        const discountPercentage = Math.round(
          ((compareAtPrice - price) / compareAtPrice) * 100
        );

        metafields.push({
          ownerId: product.id,
          namespace: "custom",
          key: "discount_percentage",
          type: "number_integer",
          value: discountPercentage.toString(),
        });
      } else {
        skippedCount++;
      }
    }

    console.log(
      `[discount-filter] ${metafields.length} products eligible, ${skippedCount} skipped`
    );
    console.log(
      "[discount-filter] Metafields to write:",
      JSON.stringify(metafields, null, 2)
    );

    if (metafields.length === 0) {
      return {
        success: true,
        updatedCount: 0,
        skippedCount,
        totalProducts: allProducts.length,
        userErrors: [],
        debugMessage:
          "No eligible products found — every product was skipped. This usually means compareAtPrice is null/0 or not greater than price for all variants checked. Check server logs for sample variant data.",
      };
    }

    const { updatedCount, userErrors } = await setMetafieldsInBatches(
      admin,
      metafields
    );

    return {
      success: userErrors.length === 0,
      updatedCount,
      skippedCount,
      totalProducts: allProducts.length,
      userErrors,
    };
  } catch (error) {
    console.error("[discount-filter] Action threw an error:", error);
    return {
      success: false,
      updatedCount: 0,
      skippedCount: 0,
      totalProducts: 0,
      userErrors: [{ field: null, message: error.message || String(error) }],
    };
  }
};

// ---- Component ----
export default function DiscountFilterPage() {
  const { productCount } = useLoaderData();
  const fetcher = useFetcher();

  const isRunning = fetcher.state === "submitting";

  const handleRunForAllProducts = useCallback(() => {
    fetcher.submit({}, { method: "post" });
  }, [fetcher]);

  return (
    <s-page heading="Discount Metafield Filler">
      {fetcher.data && (
        <s-banner tone={fetcher.data.success ? "success" : "critical"}>
          <s-paragraph>
            {fetcher.data.success
              ? `Done. Updated ${fetcher.data.updatedCount} of ${fetcher.data.totalProducts} products (${fetcher.data.skippedCount} skipped — no valid compare-at price).`
              : "Some updates failed."}
          </s-paragraph>
          {fetcher.data.userErrors?.map((err, i) => (
            <s-paragraph key={i}>{err.message}</s-paragraph>
          ))}
          {fetcher.data.debugMessage && (
            <s-paragraph>{fetcher.data.debugMessage}</s-paragraph>
          )}
        </s-banner>
      )}

      <s-section heading="Auto-fill discount_percentage metafield">
        <s-paragraph>
          {productCount !== null
            ? `Your store has ${productCount} products.`
            : "Loading product count..."}{" "}
          Clicking the button below will go through every product, calculate
          a discount percentage from compare-at price vs price, and write it
          to the custom.discount_percentage metafield. Products without a valid
          compare-at price (i.e. no discount) are skipped.
        </s-paragraph>

        <s-button
          variant="primary"
          onClick={handleRunForAllProducts}
          disabled={isRunning}
          {...(isRunning ? { loading: "" } : {})}
        >
          {isRunning ? "Processing all products..." : "Run for all products"}
        </s-button>
      </s-section>
    </s-page>
  );
}